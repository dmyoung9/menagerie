"""Visible background work with pinned sources and explicit install plans."""

import asyncio
import io
import json
import re
import shutil
import time
from itertools import islice
from pathlib import Path
from stat import S_ISREG
from urllib.parse import quote, unquote, urlsplit

import httpx
from huggingface_hub import HfApi, hf_hub_download, snapshot_download
from huggingface_hub.errors import RepositoryNotFoundError
from huggingface_hub.utils import validate_repo_id
from tqdm.auto import tqdm

from . import adapters, host, manifests, storage_usage, templates
from .download_worker import run_transfer
from .manager import redact
from .store import identity, uid

GATED_DOWNLOAD = (
    "Hugging Face access is required. Accept the repository’s terms or request "
    "access on Hugging Face. Menagerie does not support Hugging Face sign-in yet."
)


def _selected_download_outcome(job):
    """The worker returning a summary is not evidence that all files arrived."""
    result = job.get("result")
    if (
        job.get("operation") != "download_files"
        or job.get("state") != "SUCCEEDED"
        or not isinstance(result, dict)
        or not result.get("failed")
    ):
        return job
    files = result.get("files") or []
    completed = sum(row.get("status") == "downloaded" for row in files)
    if any(
        "gated repo" in (row.get("error") or "").lower()
        or (row.get("error") or "") == GATED_DOWNLOAD
        for row in files
    ):
        error = GATED_DOWNLOAD
    else:
        error = (
            "Some files could not be downloaded."
            if completed
            else "No files could be downloaded."
        )
    return job | {
        "state": "FAILED",
        "progress": "Partial download" if completed else "Download failed",
        "error": error,
    }


class _TemplateProgress(tqdm):
    """Silent progress for template-file downloads; they are small and
    non-blocking. Progress is reported as a single job line."""

    def __init__(self, *args, **kwargs):
        kwargs["file"] = io.StringIO()
        kwargs["disable"] = False
        super().__init__(*args, **kwargs)


SPLIT_GGUF = re.compile(
    r"^(?P<stem>.+)-(?P<index>\d{5})-of-(?P<total>\d{5})\.gguf$", re.IGNORECASE
)
# Deterministic identity for an acquired file. The store keys rows by (kind,
# id); deriving id from the Stage-1 (repo, revision, name) key makes re-
# acquiring the same file update one row instead of minting duplicates, and
# keeps the contract's "two files collide only when same repo/revision/path"
# invariant enforceable at the storage layer.
DF_ID_PREFIX = "df-"


def downloaded_file_id(repo: str, revision: str, name: str) -> str:
    return f"{DF_ID_PREFIX}{identity([repo, revision, name])[:20]}"


def _download_progress(owner, ident, *, report=None):
    """tqdm class reporting progress to a job.

    Returns a class (tqdm subclass) whose update() throttles job progress
    reporting to once per second. The closure captures the owning ``Jobs`` and
    job ``ident`` so ``hf_hub_download(..., tqdm_class=...)`` can drive it."""

    class Progress(tqdm):
        def __init__(self, *args, **kwargs):
            kwargs["file"] = io.StringIO()
            kwargs["disable"] = False
            self.last_report = 0
            super().__init__(*args, **kwargs)

        def update(self, n=1):
            result = super().update(n)
            if time.monotonic() - self.last_report > 1:
                transfer = {
                    "done_bytes": self.n,
                    "total_bytes": self.total,
                    "rate_bytes_per_second": self.format_dict.get("rate"),
                }
                if report is not None:
                    if self.unit == "B":
                        report(transfer)
                else:
                    owner.progress(
                        ident, "Downloading", transfer if self.unit == "B" else None
                    )
                self.last_report = time.monotonic()
            return result

    return Progress


class _AcquisitionChecksums:
    """Reuse reads within one acquisition, never across jobs or recovery."""

    def __init__(self):
        self.verified = {}

    @staticmethod
    def _signature(path):
        try:
            info = Path(path).stat()
        except FileNotFoundError:
            return None
        return (
            info.st_dev,
            info.st_ino,
            info.st_size,
            info.st_mtime_ns,
            info.st_ctime_ns,
        )

    def digest(self, path):
        before = self._signature(path)
        if before is not None and before in self.verified:
            return self.verified[before]
        checksum = adapters.file_hash(path)
        if before is not None:
            if before != self._signature(path):
                raise ValueError("Model file changed during checksum verification")
            self.verified[before] = checksum
        return checksum


def selected_download(files, filename):
    """Resolve a GGUF selection to every shard required to load it."""
    match = SPLIT_GGUF.match(filename)
    if not match:
        file = next((f for f in files if f["name"] == filename), None)
        if not file:
            raise ValueError("Selected file is not present in the pinned revision")
        return [file]
    total = int(match.group("total"))
    if total < 1:
        raise ValueError("Invalid split GGUF shard count")
    shards = []
    for file in files:
        part = SPLIT_GGUF.match(file["name"])
        if (
            part
            and part.group("stem") == match.group("stem")
            and int(part.group("total")) == total
        ):
            shards.append(file)
    shards.sort(key=lambda f: int(SPLIT_GGUF.match(f["name"]).group("index")))
    indexes = [int(SPLIT_GGUF.match(f["name"]).group("index")) for f in shards]
    if indexes != list(range(1, total + 1)):
        raise ValueError(
            f"Split GGUF is incomplete upstream: found {len(shards)} of {total} shards"
        )
    return shards


class Jobs:
    def __init__(self, manager):
        self.manager = manager
        self.store = manager.store
        # Serialize overlapping acquisitions so each retry sees fresh inventory.
        self.acquisition_lock = asyncio.Lock()
        self.download_retry_lock = asyncio.Lock()
        self.download_tasks = {}
        self.download_stop = set()
        self.download_started = set()
        self.download_views = {}
        self.recent_download_outcomes = {}

    async def transfer(
        self, ident, method, *, report=None, max_file_size=None, **options
    ):
        if ident not in self.download_tasks:
            # Direct internal calls (including tests) retain the synchronous
            # Hub adapter. API model downloads always use the isolated worker.
            return await asyncio.to_thread(
                {"file": hf_hub_download, "snapshot": snapshot_download}[method],
                **options,
                tqdm_class=_download_progress(self, ident, report=report),
            )
        try:
            return await run_transfer(
                method,
                {**options, "_menagerie_max_file_size": max_file_size},
                report or (lambda data: self.progress(ident, "Downloading", data)),
            )
        except (asyncio.CancelledError, Exception):
            # run_transfer reaps the worker before returning an error. Use the
            # same per-blob lock as the Hub to protect concurrent downloads.
            cache = self.store.root / "models" / "hf"
            if options.get("cache_dir") == str(cache) and options.get("repo_id"):
                await asyncio.to_thread(
                    storage_usage.reclaim_partials, self.store, repo=options["repo_id"]
                )
            raise

    def dashboard_jobs(self, rows, stale=False):
        by_id = {row["id"]: row for row in rows}
        if stale:
            by_id.update(self.recent_download_outcomes)
        by_id.update(self.download_views)
        return [_selected_download_outcome(by_id[ident]) for ident in sorted(by_id)]

    async def cancel_download(self, ident):
        if ident in self.download_views:
            return self.stop_download(ident)
        job = await asyncio.to_thread(self.store.get, "job", ident)
        return self.stop_download(ident, job)

    def stop_download(self, ident, stored=None):
        job = self.download_views.get(ident)
        if job is None:
            job = stored if stored is not None else self.store.get("job", ident)
        if job.get("operation") not in {"download", "download_files"}:
            raise ValueError("This job is not a model download")
        if job["state"] not in {"QUEUED", "RUNNING", "STOPPING"}:
            return job
        task = self.download_tasks.get(ident)
        if task is None:
            raise ValueError("The download worker is no longer running")
        if ident in self.download_stop:
            return job
        self.download_stop.add(ident)
        stopped = job | {"state": "STOPPING", "progress": "Cancelling download…"}
        self.download_views[ident] = stopped
        # A blocked journal must not delay signalling the transfer. Durability
        # is needed for the final outcome, not for transient progress or intent.
        if ident in self.download_started:
            task.cancel()
        return stopped

    @staticmethod
    def _new_job(name, context):
        return {
            "id": uid(),
            "name": name,
            "state": "QUEUED",
            "created_at": time.time(),
            "progress": "Queued",
            **context,
        }

    def submit(self, name, action, **context):
        return self._launch_job(
            self.store.put("job", self._new_job(name, context)), action, context
        )

    async def submit_download(self, name, action, **context):
        async def admit():
            # Do not start a worker or acknowledge the job until the QUEUED
            # insert actually commits. No storage wait occupies the API loop.
            row = await asyncio.to_thread(
                self.store.put, "job", self._new_job(name, context)
            )
            return self._launch_job(row, action, context)

        async def admit_once():
            retry_of = context.get("retry_of")
            if not retry_of:
                return await admit()
            # Keep retry idempotent now that admission can yield.
            async with self.download_retry_lock:
                for row in await asyncio.to_thread(self.store.list, "job"):
                    if row.get("retry_of") == retry_of:
                        return row
                return await admit()

        # A disconnected browser does not abandon a partly admitted job.
        task = self.manager.spawn(admit_once())
        task.add_done_callback(lambda t: None if t.cancelled() else t.exception())
        return await asyncio.shield(task)

    def _launch_job(self, job, action, context):
        name = job["name"]
        is_download = context.get("operation") in {
            "download",
            "download_files",
            "shared_deployment_import",
        }

        async def run():
            from .activity import operation_id

            token = operation_id.set(job["id"])
            current = job | {"state": "RUNNING"}
            try:
                if job["id"] in self.download_stop:
                    raise asyncio.CancelledError
                if is_download:
                    await asyncio.to_thread(
                        self.store.put, "job", current, historical=False
                    )
                    if job["id"] in self.download_stop:
                        raise asyncio.CancelledError
                    current = current.copy()
                    self.download_views[job["id"]] = current.copy()
                    self.download_started.add(job["id"])
                else:
                    self.store.put("job", current, historical=False)
                result = await action(job["id"])
                current.update(state="SUCCEEDED", result=result, progress="Complete")
                current = _selected_download_outcome(current)
            except asyncio.CancelledError:
                if job["id"] in self.download_stop:
                    current.update(state="CANCELLED", progress="Download cancelled")
                else:
                    current.update(
                        state="FAILED",
                        error="Daemon interrupted the job; retry explicitly",
                    )
                    raise
            except Exception as exc:
                current.update(state="FAILED", error=redact(str(exc)))
            finally:
                current["ended_at"] = time.time()
                files = self.download_views.get(job["id"], {}).get("file_names")
                if files:
                    current["file_names"] = files
                result = current.get("result")
                failed = (
                    result.get("failed")
                    if context.get("operation") == "download_files"
                    and isinstance(result, dict)
                    else None
                )

                def persist():
                    self.store.put("job", current, historical=False)
                    self.store.event(
                        "job",
                        {
                            "id": job["id"],
                            "operation_id": job["id"],
                            "name": name,
                            "state": current["state"],
                            "error": current.get("error"),
                            **context,
                            **({"file_names": files} if files else {}),
                            **({"failed_file_count": failed} if failed else {}),
                        },
                        context.get("deployment_id"),
                    )

                    if (
                        is_download
                        and (
                            current["state"] == "SUCCEEDED"
                            or failed
                            and result.get("downloaded")
                        )
                        and context.get("repo")
                    ):
                        from .model_library import sync

                        try:
                            sync(self.store, repo=context["repo"])
                        except (OSError, RuntimeError, ValueError):
                            self.store.event("model_library_unavailable", {})

                if is_download:
                    self.download_started.discard(job["id"])
                    self.download_views[job["id"]] = current.copy()
                    await asyncio.to_thread(persist)
                    self.recent_download_outcomes[job["id"]] = current.copy()
                    if len(self.recent_download_outcomes) > 32:
                        del self.recent_download_outcomes[
                            next(iter(self.recent_download_outcomes))
                        ]
                else:
                    persist()
                operation_id.reset(token)

        task = self.manager.spawn(run())
        if is_download:
            ident = job["id"]
            self.download_tasks[ident] = task
            self.download_views[ident] = job

            def clear(_task):
                self.download_tasks.pop(ident, None)
                self.download_views.pop(ident, None)
                self.download_stop.discard(ident)
                self.download_started.discard(ident)

            task.add_done_callback(clear)
        return job

    def import_step(self, ident, message):
        self.progress(ident, message)
        view = self.download_views.get(ident)
        if view and view.get("state") == "RUNNING":
            self.store.event(
                "deployment_import_step",
                {
                    "operation_id": ident,
                    "operation": "shared_deployment_import",
                    "deployment_name": view["name"].removeprefix("Import deployment: "),
                    "state": "RUNNING",
                    "message": message,
                },
                view.get("deployment_id"),
            )

    def model_load_step(self, ident, deployment_id, message):
        self.store.event(
            "model_load_step",
            {"operation_id": ident, "operation": "load", "message": message},
            deployment_id,
        )

    def progress(self, ident, text, transfer=None):
        view = self.download_views.get(ident)
        if view is not None:
            if view["state"] == "RUNNING":
                self.download_views[ident] = view | {
                    "progress": text,
                    "transfer": transfer,
                }
            return
        job = self.store.get("job", ident)
        if job["state"] != "RUNNING":
            return
        job["progress"] = text
        job["transfer"] = transfer
        self.store.put("job", job, historical=False)

    async def hf_search(
        self, query, *, sort="trending_score", file_format=None, offset=0, limit=30
    ):
        query = " ".join(query.split())
        exact_repo = None
        if "://" in query:
            url = urlsplit(query)
            parts = unquote(url.path).strip("/").split("/")
            if (
                url.scheme != "https"
                or url.netloc.lower() != "huggingface.co"
                or len(parts) < 2
                or not all(
                    re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", part)
                    for part in parts[:2]
                )
                or parts[0] in {"datasets", "spaces", "collections", "api"}
                or (
                    len(parts) > 2
                    and parts[2]
                    not in {"tree", "blob", "resolve", "discussions", "commit"}
                )
            ):
                raise ValueError(
                    "Paste a Hugging Face model URL or search by model name"
                )
            exact_repo = "/".join(parts[:2])
        elif re.fullmatch(
            r"[A-Za-z0-9_][A-Za-z0-9_.-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*", query
        ):
            exact_repo = query
        author = (
            query[:-1] if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*/", query) else None
        )

        def search():
            from .capabilities import hub_task_io, publisher_capabilities

            results = []
            options = {}
            if author:
                options["author"] = author
            if file_format:
                options["filter"] = file_format
            api = HfApi()
            if exact_repo:
                # A pasted model link identifies a repository, not a browse
                # query. Stale browse filters must not hide the exact target.
                if offset:
                    return []
                try:
                    models = [api.model_info(exact_repo)]
                except RepositoryNotFoundError:
                    return []
            else:
                models = api.list_models(
                    search=None if author or not query else query,
                    limit=offset + limit,
                    sort=sort,
                    # The default Hub list response omits gated even when
                    # downloads require sign-in. Fetch it in the same search.
                    expand=["gated", "downloads", "likes", "tags", "pipeline_tag"],
                    **options,
                )
            for model in islice(models, offset, offset + limit):
                task = getattr(model, "pipeline_tag", None)
                inputs, outputs = hub_task_io(task)
                published = publisher_capabilities(model.id)
                media = ("image", "audio", "video")
                results.append(
                    {
                        "id": model.id,
                        "downloads": model.downloads,
                        "gated": model.gated,
                        "likes": getattr(model, "likes", None),
                        "tags": model.tags,
                        "pipeline_tag": task,
                        "capabilities": {
                            "input": list(
                                dict.fromkeys(
                                    [
                                        *inputs,
                                        *(
                                            m
                                            for m in media
                                            if "input_" + m in published
                                        ),
                                    ]
                                )
                            ),
                            "output": list(
                                dict.fromkeys(
                                    [
                                        *outputs,
                                        *(
                                            m
                                            for m in media
                                            if "output_" + m in published
                                        ),
                                    ]
                                )
                            ),
                            "decision_model": "decisions" in published,
                        },
                    }
                )
            return results

        try:
            return await asyncio.to_thread(search)
        except Exception as exc:
            raise ValueError(
                "Model catalog unavailable: " + redact(str(exc))[:500]
            ) from exc

    async def hf_files(self, repo, revision="main"):
        def inspect():
            info = HfApi().model_info(repo, revision=revision, files_metadata=True)
            return {
                "repo": repo,
                "revision": info.sha,
                "pipeline_tag": getattr(info, "pipeline_tag", None),
                "likes": getattr(info, "likes", None),
                "downloads": getattr(info, "downloads", None),
                "tags": getattr(info, "tags", None) or [],
                "gated": getattr(info, "gated", False) or False,
                "files": [
                    {
                        "name": f.rfilename,
                        "size": f.size,
                        "sha256": f.lfs.sha256 if f.lfs else None,
                    }
                    for f in info.siblings
                ],
            }

        try:
            result = await asyncio.to_thread(inspect)
            from .capabilities import (
                inspect as inspect_capabilities,
            )
            from .capabilities import (
                publisher_capabilities,
            )

            async def read_file(filename):
                file = next((f for f in result["files"] if f["name"] == filename), None)
                if not file or file.get("size") is None or file["size"] > 1024 * 1024:
                    return None
                try:
                    url = (
                        "https://huggingface.co/"
                        f"{quote(repo, safe='/')}/resolve/"
                        f"{result['revision']}/{quote(filename, safe='/')}"
                    )
                    async with self.manager.client.stream(
                        "GET", url, follow_redirects=True, timeout=10
                    ) as response:
                        response.raise_for_status()
                        raw = bytearray()
                        async for chunk in response.aiter_bytes():
                            raw.extend(chunk)
                            if len(raw) > 1024 * 1024:
                                raise ValueError("Metadata exceeds inspection limit")
                    return raw.decode()
                except (ValueError, OSError, httpx.HTTPError):
                    return None

            published = publisher_capabilities(repo)
            small = {
                "discovery": {"findings": published},
                "pipeline_tag": result.get("pipeline_tag"),
            }
            warnings = []
            file_names = {file["name"] for file in result["files"]}
            configs = (
                ("config.json", "config"),
                ("tokenizer_config.json", "tokenizer_config"),
                ("generation_config.json", "generation_config"),
                ("processor_config.json", "processor_config"),
                ("preprocessor_config.json", "preprocessor_config"),
                ("video_preprocessor_config.json", "video_preprocessor_config"),
            )
            values = await asyncio.gather(
                *(read_file(filename) for filename, _ in configs)
            )
            for (filename, key), value in zip(configs, values, strict=True):
                if value is None:
                    if filename in file_names:
                        warnings.append(f"Could not inspect {filename}")
                    continue
                try:
                    small[key] = json.loads(value)
                except (ValueError, TypeError):
                    small[key] = {}
                if not isinstance(small[key], dict):
                    small[key] = {}

            contents = {}
            jinja_files = [
                f["name"]
                for f in result["files"]
                if f.get("name", "").lower().endswith(".jinja")
            ]
            # Keep chat-template inspection bounded for repositories with
            # many optional templates. Preserve the default before alternatives.
            jinja_files.sort(key=lambda name: (name != "chat_template.jinja", name))
            inspected_templates = jinja_files[:8]
            template_values = await asyncio.gather(
                *(read_file(filename) for filename in inspected_templates)
            )
            for filename, value in zip(
                inspected_templates, template_values, strict=True
            ):
                if value is None:
                    warnings.append(f"Could not inspect {filename}")
                else:
                    contents[filename] = value
                    if filename == "chat_template.jinja":
                        small["chat_template"] = value
            result["contents"] = contents
            result["capabilities"] = inspect_capabilities(small)
            from .companions import (
                alternate_projector_candidate,
                file_type,
                has_projector_header,
                header_modalities,
                inspectable_variant,
                prefix_metadata,
                primary_weights,
                projectors,
            )

            probes = sorted(
                (
                    f
                    for f in result["files"]
                    if f["sha256"] and inspectable_variant(f["name"])
                ),
                key=lambda f: not alternate_projector_candidate(f["name"]),
            )[:6]
            from . import speculation

            header_names = {}
            if probes:
                base = f"https://huggingface.co/{quote(repo, safe='/')}/resolve/{result['revision']}"
                headers = await asyncio.gather(
                    *(
                        prefix_metadata(
                            self.manager.client,
                            base + "/" + quote(f["name"], safe="/"),
                            partial=True,
                        )
                        for f in probes
                    )
                )
                for file, header in zip(probes, headers, strict=True):
                    header_name = header.get("general.name")
                    if (
                        isinstance(header_name, str)
                        and 0 < len(header_name) < 160
                        and header_name.strip().casefold() not in {"", "hf", "model"}
                    ):
                        header_names[file["name"]] = header_name
                    if role := speculation.mtp_role(header):
                        file["mtp"] = role
                    if has_projector_header(header):
                        file["role"] = "projector"
                        file["modalities"] = adapters.projector_metadata_modalities(
                            header
                        )
                    elif not header.get(
                        "general.architecture"
                    ) and alternate_projector_candidate(file["name"]):
                        file["role"] = "projector-candidate"
                    elif precision := file_type(header):
                        file["quantization"] = precision

            suggested_projector = (
                f"mmproj-{repo.rsplit('/', 1)[-1].casefold().removesuffix('-gguf')}-q8_0.gguf"
                if published
                else None
            )
            result["capabilities"]["dependencies"] = projectors(
                result["files"],
                media_input=any(
                    mode in result["capabilities"]["input"]
                    for mode in ("image", "audio", "video")
                ),
                preferred=suggested_projector,
                header_names=header_names,
            )
            # A GGUF conversion may omit all model/processor configuration.
            # For clearly associated files, read at most two small prefixes.
            # Don't promote the projector's media to a mixed repository.
            capability = result["capabilities"]
            associated = [
                d for d in capability["dependencies"] if d.get("matched_weights")
            ]
            primary_sets = {tuple(d["matched_weights"]) for d in associated}
            has_media_hint = any(mode != "text" for mode in capability["input"])
            if len(primary_sets) == 1 and not has_media_hint:
                unique_primary = next(iter(primary_sets))
                for companion, modalities in zip(
                    associated[:2],
                    await asyncio.gather(
                        *(
                            header_modalities(
                                self.manager.client,
                                f"https://huggingface.co/{quote(repo, safe='/')}/resolve/"
                                f"{result['revision']}/{quote(d['name'], safe='/')}",
                            )
                            for d in associated[:2]
                        )
                    ),
                    strict=True,
                ):
                    if modalities:
                        companion["modalities"] = modalities
                        # header_modalities requires a CLIP header and an
                        # explicit encoder flag, including for mmproj-* names
                        # skipped by the alternate-filename probe.
                        companion["status"] = "header-confirmed"
                # Nothing here proves the caller selected the compatible
                # engine, or that all modes (e.g. video) work.
                if set(unique_primary) == set(primary_weights(result["files"])) and any(
                    d.get("modalities") for d in associated
                ):
                    from .capabilities import finding

                    for modality in dict.fromkeys(
                        mode for d in associated for mode in d.get("modalities", [])
                    ):
                        capability["findings"][modality] = finding(
                            True,
                            source="artifact",
                            detail="Associated projector GGUF metadata; runtime not verified",
                        )
                    small["discovery"]["findings"] = capability["findings"]
                    # Reuse the usual capability projection, including evidence.
                    result["capabilities"] = inspect_capabilities(small) | {
                        "dependencies": capability["dependencies"],
                        "evidence": capability["evidence"]
                        + ["Associated projector GGUF metadata; runtime not verified"],
                    }
            from .companions import draft_matches, is_draft_candidate

            # Filename identifies candidates to inspect, not compatibility. Keep
            # unconfirmed drafts out of the primary-weight picker.
            drafts = [
                file for file in result["files"] if is_draft_candidate(file["name"])
            ]
            scanned = drafts[:6]
            headers = await asyncio.gather(
                *(
                    prefix_metadata(
                        self.manager.client,
                        f"https://huggingface.co/{quote(repo, safe='/')}/resolve/"
                        f"{result['revision']}/{quote(file['name'], safe='/')}",
                        partial=True,
                    )
                    for file in scanned
                )
            )
            for file in result["files"]:
                if file.get("role") == "projector-candidate":
                    result["capabilities"]["dependencies"].append(
                        {
                            "name": file["name"],
                            "size": file["size"],
                            "kind": "projector-candidate",
                            "status": "candidate",
                        }
                    )
            looks_like_draft = dict(
                zip((f["name"] for f in scanned), headers, strict=True)
            )
            for file in drafts:
                name = file["name"]
                matches = draft_matches(result["files"], name)
                head = (
                    speculation.mtp_role(looks_like_draft.get(name, {}))
                    == "detached-head"
                )
                file["role"] = "draft-head" if head else "draft-candidate"
                result["capabilities"]["dependencies"].append(
                    {
                        "name": name,
                        "size": file["size"],
                        "kind": "draft-head",
                        "status": "header-confirmed" if head else "candidate",
                        "matched_weights": matches if head else [],
                    }
                )
            result["capabilities"]["warnings"] = warnings
            # Identify a conventional root snapshot from its index (or single
            # model.safetensors), never by bundling every weight in a repo.
            names = {f["name"] for f in result["files"]}
            weights = []
            if "model.safetensors.index.json" in names:
                index_text = await read_file("model.safetensors.index.json")
                try:
                    index = json.loads(index_text or "{}")
                    weight_map = index.get("weight_map", {})
                    if (
                        isinstance(weight_map, dict)
                        and weight_map
                        and all(
                            isinstance(n, str) and n.endswith(".safetensors")
                            for n in weight_map.values()
                        )
                    ):
                        weights = sorted(set(weight_map.values()))
                except (ValueError, AttributeError):
                    pass
            elif "model.safetensors" in names:
                weights = ["model.safetensors"]
            if weights and "config.json" in names:
                auxiliary = [
                    n
                    for n in names
                    if "/" not in n
                    and n.endswith((".json", ".model", ".tiktoken", ".txt", ".jinja"))
                ]
                result["bundle_map"] = {
                    "Model snapshot": sorted(set(weights + auxiliary))
                }
            return result
        except Exception as exc:
            raise ValueError(
                "Repository metadata unavailable: " + redact(str(exc))[:500]
            ) from exc

    async def hf_revisions(self, repo):
        def inspect():
            refs = HfApi().list_repo_refs(repo)
            return [
                {"name": ref.name, "revision": ref.target_commit, "kind": kind}
                for kind, rows in (("branch", refs.branches), ("tag", refs.tags))
                for ref in rows
            ]

        try:
            return await asyncio.to_thread(inspect)
        except Exception as exc:
            raise ValueError(
                "Repository revisions unavailable: " + redact(str(exc))[:500]
            ) from exc

    async def hf_quantizations(self, repo):
        def search():
            return [
                {"id": m.id, "downloads": m.downloads, "tags": m.tags}
                for m in HfApi().list_models(
                    filter="base_model:quantized:" + repo, limit=50, sort="downloads"
                )
            ]

        try:
            return await asyncio.to_thread(search)
        except Exception as exc:
            raise ValueError(
                "Quantization catalog unavailable: " + redact(str(exc))[:500]
            ) from exc

    async def hf_readme(self, repo, revision="main", *, with_origin=False):
        """Fetch only the README for a pinned revision; resolve mutable refs first."""
        validate_repo_id(repo)
        resolved = revision
        if not re.fullmatch(r"[a-f0-9]{40}", revision):
            resolved = (await self.hf_files(repo, revision))["revision"]
        base = f"https://huggingface.co/{quote(repo, safe='/')}/resolve/{resolved}"

        async def fetch(filename):
            raw = bytearray()
            url = base + "/" + quote(filename, safe="")
            async with self.manager.client.stream(
                "GET", url, follow_redirects=True, timeout=15
            ) as response:
                response.raise_for_status()
                async for chunk in response.aiter_bytes():
                    raw.extend(chunk)
                    if len(raw) > 2_000_000:
                        raise ValueError("README exceeds size limit")
            return raw.decode("utf-8", errors="replace")

        for filename in ("README.md", "README", "readme.md"):
            try:
                content = await fetch(filename)
                return (filename, content) if with_origin else content
            except (ValueError, OSError, httpx.HTTPError):
                continue
        return None

    async def download(
        self,
        ident,
        repo,
        revision,
        filename,
        projector=None,
        *,
        draft=None,
        upstream_ref=None,
    ):
        if not re.fullmatch(r"[a-f0-9]{40}", revision):
            raise ValueError("Select a resolved 40-character model revision")
        metadata = await self.hf_files(repo, revision)
        if metadata.get("gated"):
            raise ValueError(GATED_DOWNLOAD)
        from .companions import is_projector

        companion = None
        if projector:
            companion = next(
                (
                    f
                    for f in metadata["files"]
                    if f["name"] == projector
                    and (is_projector(f["name"]) or f.get("role") == "projector")
                ),
                None,
            )
            if (
                not companion
                or not companion.get("size")
                or projector == filename
                or filename == "__safetensors__"
            ):
                raise ValueError(
                    "Choose a distinct GGUF projector from the pinned repository"
                )

        head = None
        if draft:
            from .companions import draft_matches

            head = next(
                (
                    f
                    for f in metadata["files"]
                    if f["name"] == draft and f.get("role") == "draft-head"
                ),
                None,
            )
            if (
                not head
                or not head.get("size")
                or filename not in draft_matches(metadata["files"], draft)
            ):
                raise ValueError(
                    "Choose a verified MTP head associated with these weights in the pinned repository"
                )

        async def attach_companions(artifact):
            if task := metadata.get("pipeline_tag"):
                artifact["metadata"]["pipeline_tag"] = task
            if upstream_ref:
                artifact["upstream_ref"] = upstream_ref
            if companion:
                path = await fetch_gguf(companion, "Downloading multimodal projector")
                self.progress(ident, "Verifying multimodal projector")
                digest = await asyncio.to_thread(adapters.file_hash, path)
                if companion["sha256"] and digest != companion["sha256"]:
                    raise ValueError("Projector checksum mismatch")
                if not is_projector(companion["name"]):
                    from .companions import has_projector_header

                    if not has_projector_header(
                        await asyncio.to_thread(adapters.gguf_metadata, path)
                    ):
                        raise ValueError(
                            "Downloaded file does not contain a verified projector header"
                        )
                artifact["metadata"]["projector"] = {
                    "name": projector,
                    "path": str(path),
                    "sha256": digest,
                    "size": companion["size"],
                    "modalities": await asyncio.to_thread(
                        adapters.projector_modalities, path
                    ),
                }
            if head:
                from .speculation import head_matches_target

                path = await fetch_gguf(head, "Downloading MTP head")
                self.progress(ident, "Verifying MTP head")
                digest = await asyncio.to_thread(adapters.file_hash, path)
                if head["sha256"] and digest != head["sha256"]:
                    raise ValueError("MTP head checksum mismatch")
                header = await asyncio.to_thread(adapters.gguf_metadata, path)
                if not head_matches_target(header, artifact["metadata"]):
                    raise ValueError(
                        "MTP head metadata does not match the target model"
                    )
                artifact["metadata"]["draft_head"] = {
                    "name": draft,
                    "path": str(path),
                    "sha256": digest,
                    "size": head["size"],
                }
            await self._persist_template_assets(
                artifact, repo, revision, metadata, ident=ident
            )
            return await self._finish_storage(self.store.put, "artifact", artifact)

        if filename == "__safetensors__":
            groups = manifests.detect_groups(
                metadata["files"], metadata.get("bundle_map")
            )
            group = next(
                (g for g in groups if g["id"] == "bundle-Model snapshot"), None
            )
            by_name = {f["name"]: f for f in metadata["files"]}
            if not group or not group["complete"]:
                raise ValueError(
                    "No complete indexed safetensors snapshot. Review the repository files."
                )
            names = group["required"]
            # Hub snapshot allow_patterns are globs, not literal paths.
            if any(
                re.search(r"[*?\[\]\\]", name)
                or any(part in {"", ".", ".."} for part in name.split("/"))
                for name in names
            ):
                raise ValueError(
                    "Snapshot contains a file path that cannot be selected exactly"
                )
            files = [by_name[name] for name in names]
            if any(not f["size"] for f in files):
                raise ValueError(
                    "A safetensors snapshot with known file sizes is required"
                )
            size = sum(f["size"] for f in files)
            destination = self.store.root / "models"
            await asyncio.to_thread(self._download_destination, destination, size)
            self.progress(
                ident,
                f"Downloading {len(files)} files",
            )
            path = await self.transfer(
                ident,
                "snapshot",
                repo_id=repo,
                revision=revision,
                allow_patterns=[f["name"] for f in files],
                max_file_size=max(f["size"] for f in files),
                cache_dir=str(destination / "hf"),
            )
            self.progress(ident, "Verifying repository file checksums")
            artifact = await asyncio.to_thread(
                adapters.inspect_artifact, path, True, snapshot_files=names
            )
            for file in files:
                if (
                    file["sha256"]
                    and artifact["metadata"]["file_sha256"].get(file["name"])
                    != file["sha256"]
                ):
                    raise ValueError(f"Checksum mismatch: {file['name']}")
            artifact.update(
                id="artifact-" + artifact["sha256"][:20],
                name=repo,
                source="huggingface",
                repo=repo,
                source_revision=revision,
            )
            artifact["metadata"]["discovery"] = metadata.get("capabilities", {})
            if task := metadata.get("pipeline_tag"):
                artifact["metadata"]["pipeline_tag"] = task
            snapshot_group = (metadata.get("bundle_map") or {}).get("Model snapshot")
            if snapshot_group:
                artifact["metadata"]["repository_files"] = snapshot_group
            if upstream_ref:
                artifact["upstream_ref"] = upstream_ref
            await self._persist_template_assets(
                artifact, repo, revision, metadata, ident=ident
            )
            return await self._finish_storage(self.store.put, "artifact", artifact)
        if not filename.lower().endswith(".gguf"):
            raise ValueError("Select a GGUF file or safetensors snapshot")
        shards = selected_download(metadata["files"], filename)
        if any(not f.get("size") for f in shards):
            raise ValueError("Download requires known file sizes")
        size = sum(f["size"] for f in shards)
        destination = self.store.root / "models"
        total_bytes = size + sum(f["size"] for f in (companion, head) if f)
        await asyncio.to_thread(self._download_destination, destination, total_bytes)
        completed_bytes = 0

        async def fetch_gguf(file, stage):
            nonlocal completed_bytes
            offset = completed_bytes

            def report(transfer):
                done = min(file["size"], max(0, transfer["done_bytes"]))
                self.progress(
                    ident,
                    stage,
                    transfer={
                        "done_bytes": offset + done,
                        "total_bytes": total_bytes,
                        "rate_bytes_per_second": transfer["rate_bytes_per_second"],
                    },
                )

            report({"done_bytes": 0, "rate_bytes_per_second": None})
            path = await self.transfer(
                ident,
                "file",
                repo_id=repo,
                filename=file["name"],
                revision=revision,
                max_file_size=file["size"],
                cache_dir=str(destination / "hf"),
                report=report,
            )
            completed_bytes += file["size"]
            return path

        if len(shards) > 1:
            paths = []
            for position, shard in enumerate(shards, 1):
                paths.append(
                    await fetch_gguf(
                        shard, f"Downloading model weights ({position}/{len(shards)})"
                    )
                )
            self.progress(ident, f"Verifying checksums for {len(shards)} shards")
            digests = []
            for shard, path in zip(shards, paths):
                digest = await asyncio.to_thread(adapters.file_hash, path)
                if shard["sha256"] and digest != shard["sha256"]:
                    raise ValueError(
                        f"Downloaded checksum does not match repository metadata: {shard['name']}"
                    )
                digests.append(digest)
            artifact = await asyncio.to_thread(
                adapters.inspect_artifact, paths[0], False
            )
            artifact.update(
                id="artifact-" + digests[0][:20],
                name=SPLIT_GGUF.match(filename).group("stem").split("/")[-1],
                size_bytes=size,
                sha256=digests[0],
                source="huggingface",
                repo=repo,
                source_revision=revision,
            )
            artifact["metadata"]["shards"] = [
                {"name": f["name"], "path": str(p), "size": f["size"], "sha256": d}
                for f, p, d in zip(shards, paths, digests)
            ]
            artifact["metadata"]["discovery"] = metadata.get("capabilities", {})
            return await attach_companions(artifact)
        file = shards[0]
        path = await fetch_gguf(file, "Downloading model weights")
        self.progress(ident, "Verifying SHA-256 and reading metadata")
        artifact = await asyncio.to_thread(adapters.inspect_artifact, path, True)
        if file["sha256"] and artifact["sha256"] != file["sha256"]:
            raise ValueError("Downloaded checksum does not match repository metadata")
        artifact.update(
            id="artifact-" + artifact["sha256"][:20],
            source="huggingface",
            repo=repo,
            source_revision=revision,
        )
        artifact["metadata"]["repository_filename"] = file["name"]
        artifact["metadata"]["discovery"] = metadata.get("capabilities", {})
        return await attach_companions(artifact)

    async def download_files(
        self,
        ident,
        repo,
        revision,
        selected,
        bundle_map=None,
        *,
        verify_local=False,
        upstream_ref=None,
    ):
        async with self.acquisition_lock:
            return await self._download_files(
                ident,
                repo,
                revision,
                selected,
                bundle_map,
                verify_local=verify_local,
                upstream_ref=upstream_ref,
            )

    @staticmethod
    async def _finish_storage(function, *args, **kwargs):
        write = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))
        try:
            return await asyncio.shield(write)
        except asyncio.CancelledError:
            # Let ordered mutations settle before publishing the cancellation.
            # The cancellation signal itself and unrelated work stay immediate.
            await write
            raise

    async def _commit_file(self, *args, **kwargs):
        return await self._finish_storage(self._set_file, *args, **kwargs)

    def _download_destination(self, destination, required_bytes):
        destination.mkdir(parents=True, exist_ok=True)
        if (
            required_bytes
            and shutil.disk_usage(destination).free < required_bytes + 1024**3
        ):
            raise ValueError("Insufficient disk capacity (1 GiB reserve required)")

    async def _download_files(
        self,
        ident,
        repo,
        revision,
        selected,
        bundle_map=None,
        *,
        verify_local=False,
        upstream_ref=None,
    ):
        """Download selected files and register complete model groups.
        Partial success: one file failing never
        cancels the others — each file is recorded with its own status and the
        job returns a summary. Re-running with the same selection re-acquires only
        the failed/missing files (already-downloaded bytes are never retransferred),
        which is exactly the "Retry failed files" path."""
        if not re.fullmatch(r"[a-f0-9]{40}", revision):
            raise ValueError("Select a resolved 40-character model revision")
        metadata = await self.hf_files(repo, revision)
        if metadata.get("gated"):
            raise ValueError(GATED_DOWNLOAD)
        resolved = metadata["revision"]
        manifest = manifests.build_manifest(
            repo,
            resolved,
            metadata["files"],
            bundle_map if bundle_map is not None else metadata.get("bundle_map"),
        )
        required = manifests.required_files(manifest, selected)
        # Selection strings identify groups, not necessarily individual paths.
        # Keep the exact resolved files in the live job and final event; do not
        # make history reconstruct a pinned manifest or guess bundle members.
        if ident in self.download_views:
            self.download_views[ident] |= {"file_names": required}

        name_to_group = {n: g["id"] for g in manifest["groups"] for n in g["required"]}
        files_by_name = {f["name"]: f for f in metadata["files"]}
        statuses = await asyncio.to_thread(
            self._file_statuses, repo, resolved, verify_local=verify_local
        )

        if verify_local:
            # This worker owns acquisition_lock. A surviving "downloading"
            # marker cannot belong to another files worker; recover it on
            # explicit retry if a daemon exit prevented normal finalization.
            statuses = {
                name: "failed" if status == "downloading" else status
                for name, status in statuses.items()
            }

        destination = self.store.root / "models" / "hf"
        # Reserve space only for the bytes we actually intend to transfer (skip
        # already-downloaded and in-flight files).
        to_transfer = [
            n
            for n in required
            if statuses.get(n, "not_downloaded") not in ("downloaded", "downloading")
        ]
        transfer_bytes = sum(
            (files_by_name.get(n) or {}).get("size") or 0 for n in to_transfer
        )
        await asyncio.to_thread(self._download_destination, destination, transfer_bytes)

        checksums = _AcquisitionChecksums()
        results = {"downloaded": 0, "failed": 0, "skipped": 0, "files": []}
        for position, name in enumerate(required, 1):
            status = statuses.get(name, "not_downloaded")
            file = files_by_name.get(name, {})
            group_id = name_to_group.get(name)
            self.progress(ident, f"Downloading {name} ({position}/{len(required)})")
            if status in ("downloaded", "downloading"):
                # Already acquired (or still in flight); never retransfer
                # completed bytes.
                results["skipped"] += 1
                results["files"].append({"name": name, "status": status})
                continue
            try:
                await self._commit_file(
                    repo,
                    resolved,
                    name,
                    group_id=group_id,
                    role=file.get("role"),
                    size_bytes=file.get("size"),
                    status="downloading",
                )

                def report_file(data):
                    self.progress(
                        ident, f"Downloading {name} ({position}/{len(required)})", data
                    )

                path = await self.transfer(
                    ident,
                    "file",
                    repo_id=repo,
                    filename=name,
                    revision=resolved,
                    max_file_size=file.get("size"),
                    cache_dir=str(destination),
                    report=report_file,
                )
                sha = None
                if file.get("sha256"):
                    self.progress(
                        ident, f"Verifying {name} ({position}/{len(required)})"
                    )
                    sha = await asyncio.to_thread(checksums.digest, path)
                    if sha != file["sha256"]:
                        raise ValueError(
                            "Downloaded checksum does not match repository metadata"
                        )
                await self._commit_file(
                    repo,
                    resolved,
                    name,
                    status="downloaded",
                    local_path=str(path),
                    sha256=sha,
                    error=None,
                )
                results["downloaded"] += 1
                results["files"].append({"name": name, "status": "downloaded"})
            except asyncio.CancelledError:
                await self._commit_file(
                    repo,
                    resolved,
                    name,
                    status="failed",
                    error="Download cancelled; completed files are kept",
                )
                raise
            except Exception as exc:
                error = redact(str(exc))
                await self._commit_file(
                    repo, resolved, name, status="failed", error=error
                )
                results["failed"] += 1
                results["files"].append(
                    {"name": name, "status": "failed", "error": error}
                )
        if upstream_ref:
            metadata = metadata | {"upstream_ref": upstream_ref}
        selected_manifest = {
            "groups": [g for g in manifest["groups"] if g["id"] in selected]
        }
        self.progress(ident, "Registering downloaded models")
        errors = await self._register_downloaded_models(
            repo, resolved, selected_manifest, metadata, checksums=checksums
        )
        if errors:
            raise ValueError(
                "Files downloaded, but model registration failed: " + "; ".join(errors)
            )
        self.progress(ident, "Complete")
        return results

    async def _register_downloaded_models(
        self, repo, revision, manifest, metadata, *, checksums=None
    ):
        checksums = checksums or _AcquisitionChecksums()
        errors = []
        for group in manifest["groups"]:
            try:
                await self._register_downloaded_group(
                    repo, revision, group, metadata, checksums=checksums
                )
            except (ValueError, OSError, KeyError) as exc:
                errors.append(f"{group['name']}: {redact(str(exc))}")
        return errors

    async def _register_downloaded_group(
        self, repo, revision, group, metadata, *, checksums
    ):
        """Inspect only complete, local model groups; never fetch weights here.

        A registration marker survives artifact removal. Explicit acquisition may
        register it again, but startup recovery must not undo a user's deletion.
        """
        prepared = await asyncio.to_thread(
            self._prepare_downloaded_group, repo, revision, group, metadata, checksums
        )
        if prepared is not None:
            await self._finish_storage(
                self._persist_downloaded_group, repo, revision, metadata, *prepared
            )

    def _prepare_downloaded_group(self, repo, revision, group, metadata, checksums):
        names = group["required"]
        if not group["complete"] or not names:
            return
        split = group["kind"] == "gguf_split"
        snapshot = group["kind"] == "safetensors"
        if not snapshot and (
            manifests.COMPANION.search(group["name"].lower())
            or any(manifests.is_draft_candidate(name) for name in names)
        ):
            return
        if not (
            split
            or snapshot
            or (group["kind"] == "standalone" and names[0].lower().endswith(".gguf"))
        ):
            return
        rows = [self._get_file(repo, revision, name) for name in names]
        if any(not row or row["status"] != "downloaded" for row in rows):
            return
        if all(row.get("registered_artifact_id") for row in rows):
            if metadata is None or any(
                a["id"] == rows[0]["registered_artifact_id"]
                for a in self.store.list("artifact")
            ):
                return
        paths = [Path(row["local_path"]) for row in rows if row.get("local_path")]
        if len(paths) != len(rows) or not all(p.is_file() for p in paths):
            return
        digests = [checksums.digest(p) for p in paths]
        for row, digest in zip(rows, digests):
            if row.get("sha256") and row["sha256"] != digest:
                raise ValueError(f"Cached checksum mismatch: {row['name']}")
        if snapshot:
            weights = [p for n, p in zip(names, paths) if n.endswith(".safetensors")]
            if not weights or len({p.parent for p in weights}) != 1:
                raise ValueError("Model bundle must identify one snapshot directory")
            path = weights[0].parent
        else:
            path = paths[0]
        artifact = adapters.inspect_artifact(path, snapshot, hash_file=checksums.digest)
        if not snapshot:
            from .companions import has_projector_header
            from .speculation import mtp_role

            header = artifact.get("metadata", {})
            role = (
                "projector"
                if has_projector_header(header)
                else "draft-head"
                if mtp_role(header) == "detached-head"
                else None
            )
            if role:
                return rows, artifact, role
        if not snapshot:
            artifact["sha256"] = digests[0]
        artifact.update(
            id="artifact-" + artifact["sha256"][:20],
            source="huggingface",
            repo=repo,
            source_revision=revision,
        )
        if snapshot:
            artifact["name"] = repo
        elif not split:
            artifact["name"] = names[0].rsplit("/", 1)[-1].removesuffix(".gguf")
        if split:
            artifact["name"] = group["name"].split("/")[-1]
            artifact["size_bytes"] = sum(p.stat().st_size for p in paths)
            artifact["metadata"]["shards"] = [
                {"name": n, "path": str(p), "size": p.stat().st_size, "sha256": d}
                for n, p, d in zip(names, paths, digests)
            ]
        return rows, artifact, None

    def _persist_downloaded_group(self, repo, revision, metadata, rows, artifact, role):
        if role:
            for row in rows:
                self._set_file(
                    repo, revision, row["name"], status=row["status"], role=role
                )
            return
        existing = next(
            (a for a in self.store.list("artifact") if a["id"] == artifact["id"]), None
        )
        if existing is None:
            if ref := (metadata or {}).get("upstream_ref"):
                artifact["upstream_ref"] = ref
            artifact["metadata"]["discovery"] = (metadata or {}).get("capabilities", {})
            if task := (metadata or {}).get("pipeline_tag"):
                artifact["metadata"]["pipeline_tag"] = task
            # Cached/embedded templates only; registration adds no transfers.
            templates.ensure_defaults(artifact)
            drafts = templates.collect_template_drafts(artifact, metadata or {})
            for draft in drafts:
                if draft["kind"] != "published":
                    continue
                # Published drafts initially carry repository-relative paths.
                # Materialize their already-inspected contents so runtime flags
                # never point at a relative/nonexistent repository filename.
                draft["file_path"] = None
                if draft.get("content") is not None:
                    template_path = (
                        self.store.root
                        / "templates"
                        / artifact["id"]
                        / (identity(draft["content"]) + ".jinja")
                    )
                    template_path.parent.mkdir(parents=True, exist_ok=True)
                    template_path.write_text(draft["content"], encoding="utf-8")
                    draft["file_path"] = str(template_path)
            templates.create_template_assets(
                self.store,
                artifact["id"],
                drafts,
            )
            self.store.put("artifact", artifact)
        for row in rows:
            self._set_file(
                repo,
                revision,
                row["name"],
                status=row["status"],
                registered_artifact_id=artifact["id"],
            )

    async def recover_downloaded_models(self):
        """Recover pre-registration GGUF downloads without contacting upstream.

        Split names encode the full required shard set. Unidentified safetensors
        cannot safely be reconstructed from an incomplete inventory alone.
        """
        inventories = {}
        for row in self.store.list("downloaded_file"):
            inventories.setdefault((row["repo"], row["source_revision"]), []).append(
                row
            )
        for (repo, revision), rows in inventories.items():
            manifest = manifests.build_manifest(
                repo,
                revision,
                [
                    {
                        "name": r["name"],
                        "size": r.get("size_bytes"),
                        "sha256": r.get("sha256"),
                        "role": r.get("role"),
                    }
                    for r in rows
                ],
            )
            errors = await self._register_downloaded_models(
                repo, revision, manifest, None
            )
            if errors:
                self.store.event("model_registration_failed", {"errors": errors})

    @staticmethod
    def _file_local_status(record):
        status = record.get("status", "not_downloaded")
        path = record.get("local_path")
        return (
            "missing"
            if status == "downloaded" and not (path and Path(path).is_file())
            else status
        )

    def _file_statuses(self, repo, resolved, *, verify_local=False):
        """Current local acquisition status per file at (repo, resolved)."""
        statuses = {}
        for record in self.store.list("downloaded_file"):
            if record.get("repo") == repo and record.get("source_revision") == resolved:
                statuses[record["name"]] = (
                    self._file_local_status(record)
                    if verify_local
                    else record.get("status", "not_downloaded")
                )
        return statuses

    def _get_file(self, repo, resolved, name):
        try:
            return self.store.get(
                "downloaded_file", downloaded_file_id(repo, resolved, name)
            )
        except KeyError:
            return None

    def _set_file(self, repo, resolved, name, **overrides):
        """Create or update the ``DownloadedFile`` record for (repo, resolved,
        name). Byte facts already on the row (group_id, size_bytes, sha256,
        local_path) are preserved unless the caller supplies fresh values;
        status/error always come from the caller. The deterministic id makes a
        re-acquire of the same (repo, revision, path) update one row instead
        of minting a duplicate."""
        existing = self._get_file(repo, resolved, name)
        data = manifests.downloaded_file_record(repo, resolved, name)
        if existing is not None:
            for key in (
                "group_id",
                "role",
                "size_bytes",
                "sha256",
                "local_path",
                "error",
                "registered_artifact_id",
            ):
                if key not in overrides:
                    data[key] = existing.get(key)
        data.update(overrides)
        data["id"] = downloaded_file_id(repo, resolved, name)
        return self.store.put(
            "downloaded_file",
            data,
            expected=existing["revision"] if existing else None,
        )

    @staticmethod
    def _local_aliases(files, records):
        """Find locally available bytes without claiming alias paths exist."""
        by_content = {}
        for file in files:
            digest, size = file.get("sha256"), file.get("size")
            if (
                isinstance(digest, str)
                and re.fullmatch(r"[a-fA-F0-9]{64}", digest)
                and type(size) is int
                and size >= 0
            ):
                by_content.setdefault((digest.lower(), size), []).append(file["name"])
        available = set()
        for (digest, size), names in by_content.items():
            if len(names) < 2:
                continue
            for name in names:
                source = records.get(name, {})
                recorded_digest = source.get("sha256")
                path = source.get("local_path")
                if (
                    source.get("status") != "downloaded"
                    or not isinstance(recorded_digest, str)
                    or recorded_digest.lower() != digest
                    or not path
                ):
                    continue
                try:
                    info = Path(path).stat()
                except OSError:
                    continue
                if S_ISREG(info.st_mode) and info.st_size == size:
                    available.update(
                        alias
                        for alias in names
                        if records.get(alias, {}).get("status") != "downloaded"
                    )
                    break
        return available

    async def manifest(
        self,
        repo,
        revision="main",
        bundle_map=None,
        selected=None,
        *,
        verify_local=False,
    ):
        """Repository file manifest (groups) enriched with current local per-file
        acquisition status; plus required/pending/retry for the given selection
        (if any). No bytes are transferred. Raises ``ValueError`` if the
        supplied selection is stale for the resolved revision."""
        metadata = await self.hf_files(repo, revision)
        resolved = metadata["revision"]
        manifest = manifests.build_manifest(
            repo,
            resolved,
            metadata["files"],
            bundle_map if bundle_map is not None else metadata.get("bundle_map"),
        )
        records = {
            row["name"]: row
            for row in self.store.list("downloaded_file")
            if row.get("repo") == repo and row.get("source_revision") == resolved
        }
        statuses = await asyncio.to_thread(
            lambda: {
                name: self._file_local_status(row)
                if verify_local
                else row.get("status", "not_downloaded")
                for name, row in records.items()
            }
        )
        available = await asyncio.to_thread(
            self._local_aliases, manifest["files"], records
        )

        file_rows = []
        for file in manifest["files"]:
            name = file["name"]
            record = records.get(name)
            file_rows.append(
                {
                    "name": name,
                    "size": file.get("size"),
                    "sha256": file.get("sha256"),
                    **{key: file[key] for key in ("role", "mtp") if key in file},
                    "status": statuses.get(name, "not_downloaded"),
                    **({"available_locally": True} if name in available else {}),
                    "local_path": record.get("local_path") if record else None,
                    "error": record.get("error") if record else None,
                }
            )
        groups = []
        for group in manifest["groups"]:
            per_file = {n: statuses.get(n, "not_downloaded") for n in group["required"]}
            groups.append(
                {
                    **group,
                    "local_status": per_file,
                    "downloaded_count": sum(
                        1 for s in per_file.values() if s == "downloaded"
                    ),
                    "failed_count": sum(1 for s in per_file.values() if s == "failed"),
                    "downloading_count": sum(
                        1 for s in per_file.values() if s == "downloading"
                    ),
                }
            )
        result = {
            "repo": repo,
            "revision": resolved,
            "gated": metadata.get("gated") or False,
            "pipeline_tag": metadata.get("pipeline_tag"),
            "likes": metadata.get("likes"),
            "downloads": metadata.get("downloads"),
            "tags": metadata.get("tags") or [],
            "files": file_rows,
            "groups": groups,
            "dependencies": (metadata.get("capabilities") or {}).get(
                "dependencies", []
            ),
        }
        if selected is not None:
            result["selected"] = manifests.validate_selection(manifest, selected)
            result["required_files"] = manifests.required_files(manifest, selected)
            result["pending"] = manifests.pending(manifest, selected, statuses)
            result["retry_targets"] = manifests.retry_targets(
                manifest, selected, statuses
            )
        return result

    async def _download_template_file(self, repo, revision, filename):
        destination = self.store.root / "models" / "hf"
        return await asyncio.to_thread(
            hf_hub_download,
            repo_id=repo,
            filename=filename,
            revision=revision,
            cache_dir=str(destination),
            tqdm_class=_TemplateProgress,
        )

    async def _persist_template_assets(
        self, artifact, repo, revision, metadata, *, ident=None
    ):
        def prepare():
            templates.ensure_defaults(artifact)
            return templates.collect_template_drafts(artifact, metadata or {})

        drafts = await asyncio.to_thread(prepare)
        snapshot_root = (
            Path(artifact["local_path"])
            if artifact.get("format") == "safetensors"
            else None
        )
        for draft in drafts:
            if draft.get("kind") != "published" or not draft.get("relative_path"):
                continue
            rel = draft["relative_path"]
            if snapshot_root is not None and await asyncio.to_thread(
                (snapshot_root / rel).is_file
            ):
                # Safetensors snapshots already carry the companion files.
                draft["file_path"] = str(snapshot_root / rel)
                continue
            try:
                if ident in self.download_tasks:
                    path = await self.transfer(
                        ident,
                        "file",
                        repo_id=repo,
                        filename=rel,
                        revision=revision,
                        cache_dir=str(self.store.root / "models" / "hf"),
                        report=lambda _data: None,
                    )
                else:
                    path = await self._download_template_file(repo, revision, rel)
                draft["file_path"] = str(path)
            except Exception as exc:
                draft["file_path"] = None
                draft["status"] = "failed"
                draft["error"] = redact(str(exc))[:500]
        return await self._finish_storage(
            templates.create_template_assets, self.store, artifact["id"], drafts
        )

    async def refresh_templates(self, ident):
        artifact = self.store.get("artifact", ident)
        if (
            artifact.get("source") != "huggingface"
            or not artifact.get("repo")
            or not artifact.get("source_revision")
        ):
            # Local/imported artifact: re-index embedded templates only.
            templates.ensure_defaults(artifact)
            templates.create_template_assets(
                self.store,
                artifact["id"],
                templates.collect_template_drafts(artifact, {}),
            )
            return {
                "refreshed": 0,
                "template_count": len(
                    templates.list_template_assets(self.store, ident)
                ),
            }
        metadata = await self.hf_files(artifact["repo"], artifact["source_revision"])
        saved = await self._persist_template_assets(
            artifact, artifact["repo"], artifact["source_revision"], metadata
        )
        self.store.put("artifact", artifact)
        return {
            "refreshed": len(saved),
            "template_count": len(templates.list_template_assets(self.store, ident)),
        }

    def install_plan(self, source):
        engine = source.get("engine")
        if engine != "llama.cpp":
            raise ValueError(
                "Native source builds support llama.cpp-compatible repositories; register other runtime executables or pinned OCI images"
            )
        url, commit = source.get("url", ""), source.get("commit", "")
        if not re.fullmatch(
            r"https://[A-Za-z0-9.-]+/[A-Za-z0-9_./-]+", url
        ) or not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise ValueError("Supply an HTTPS repository and exact 40-character commit")
        # Fail before a long clone when the host cannot produce the built
        # binary: blackwell-class GPUs need a 12.8+ toolkit.
        toolkit = host.cuda_toolkit()
        capabilities = host.gpu_capabilities()
        newest = capabilities[-1] if capabilities else None
        if toolkit is None:
            raise ValueError(
                "No CUDA toolkit (nvcc) found. Source builds request an NVIDIA CUDA "
                "build; install CUDA 12.8 or newer with the matching driver, or "
                "install a prebuilt engine instead"
            )
        if newest and newest >= (12, 0) and toolkit < (12, 8):
            raise ValueError(
                f"CUDA toolkit {toolkit[0]}.{toolkit[1]} cannot target compute "
                f"capability {newest[0]}.{newest[1]}. Install CUDA 12.8 or newer, "
                "or install a prebuilt engine instead"
            )
        root = (
            self.store.root
            / "runtimes"
            / (engine.replace(".", "-") + "-" + commit[:12])
        )
        configure = [
            "cmake",
            "-S",
            str(root),
            "-B",
            str(root / "build"),
            "-DGGML_CUDA=ON",
            "-DLLAMA_CURL=OFF",
            "-DCMAKE_BUILD_TYPE=Release",
        ]
        if capabilities:
            configure.append(
                "-DCMAKE_CUDA_ARCHITECTURES="
                + ";".join(f"{major}{minor}" for major, minor in capabilities)
            )
        commands = [
            [
                "git",
                "clone",
                "--no-checkout",
                "--filter=blob:none",
                "--",
                url,
                str(root),
            ],
            ["git", "-C", str(root), "checkout", "--detach", commit],
            ["git", "-C", str(root), "submodule", "update", "--init", "--recursive"],
            configure,
            [
                "cmake",
                "--build",
                str(root / "build"),
                "--target",
                "llama-server",
                "-j",
                "4",
            ],
        ]
        plan = {
            "engine": engine,
            "url": url,
            "commit": commit,
            "root": str(root),
            "toolchain": {
                "cuda": f"{toolkit[0]}.{toolkit[1]}",
                "architectures": [f"{major}{minor}" for major, minor in capabilities],
            },
            "commands": commands,
            "warning": "This executes third-party CMake/build code as your user. Review and trust the pinned source. No sudo or downloaded install scripts.",
        }
        return plan | {"token": identity(plan)}

    async def install(self, ident, source, token):
        plan = self.install_plan(source)
        if token != plan["token"]:
            raise ValueError("Installation plan changed")
        if Path(plan["root"]).exists():
            raise ValueError(
                "Installation directory exists; preserve it and register its binary or choose another version"
            )
        Path(plan["root"]).parent.mkdir(parents=True, exist_ok=True)
        for argv in plan["commands"]:
            self.progress(ident, " ".join(argv))
            output = await adapters.command(argv, timeout=3600)
            self.store.event(
                "install",
                {"job": ident, "command": argv, "output_tail": redact(output[-3000:])},
            )
        runtime = {
            "name": f"{plan['engine']} {plan['commit'][:12]}",
            "engine": plan["engine"],
            "execution_kind": "native",
            "executable": str(Path(plan["root"]) / "build/bin/llama-server"),
            "commit": plan["commit"],
            "fork_url": plan["url"],
            "env": {},
            "trust": True,
            "command_template": [],
        }
        runtime["capabilities"] = await adapters.probe(runtime)
        return self.store.put("runtime", runtime)
