"""Remove only attributable, pinned weights in the instance-owned Hub cache."""

import hashlib
import hmac
import os
import re
import stat
from contextlib import ExitStack
from pathlib import Path, PurePosixPath
from typing import NamedTuple

from . import adapters, storage_usage, templates
from .store import encode

_HEX = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_REVISION = re.compile(r"[0-9a-f]{40}")
_REPO = re.compile(r"[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)?")
_DIGEST = re.compile(r"[0-9a-f]{64}")


def _rows(store, artifact):
    if (
        artifact.get("source") != "huggingface"
        or not _REPO.fullmatch(artifact.get("repo") or "")
        or not _REVISION.fullmatch(artifact.get("source_revision") or "")
    ):
        raise ValueError("This model is not a pinned Menagerie download.")
    fmt = artifact.get("format")
    extension = {"gguf": ".gguf", "safetensors": ".safetensors"}.get(fmt)
    if not extension:
        raise ValueError("This model’s files are not managed here.")
    rows = []
    for row in store.list("downloaded_file"):
        if (
            row.get("registered_artifact_id") != artifact["id"]
            or row.get("repo") != artifact["repo"]
            or row.get("source_revision") != artifact["source_revision"]
            or row.get("role") in {"projector", "draft-head"}
            or not row.get("name", "").lower().endswith(extension)
        ):
            continue
        name = row["name"]
        rel = PurePosixPath(name)
        if (
            rel.is_absolute()
            or ".." in rel.parts
            or rel.as_posix() != name
            or "\\" in name
            or not _DIGEST.fullmatch(row.get("sha256") or "")
        ):
            raise ValueError("The model’s pinned file inventory is incomplete.")
        rows.append(row)
    if not rows and fmt == "gguf":
        rows = _legacy_gguf_row(store, artifact)
    if not rows or len(rows) > 128:
        raise ValueError("The model’s pinned file inventory is incomplete.")
    return sorted(rows, key=lambda row: row["name"])


def _root(store, artifact):
    repo = "models--" + artifact["repo"].replace("/", "--")
    root = store.root / "models" / "hf" / repo
    if root.resolve() != root:
        raise ValueError("This model’s cache is outside managed storage.")
    return repo, root


def _legacy_gguf_row(store, artifact):
    """Recognize one exact managed GGUF from imports that only saved the model."""
    from .jobs import downloaded_file_id

    digest = artifact.get("sha256") or ""
    stored = Path(artifact.get("local_path") or "")
    if (
        not _DIGEST.fullmatch(digest)
        or not stored.is_absolute()
        or artifact.get("storage_missing")
        or (artifact.get("metadata") or {}).get("shards")
    ):
        return []
    _, root = _root(store, artifact)
    snapshot = root / "snapshots" / artifact["source_revision"]
    if snapshot.resolve() != snapshot:
        return []
    try:
        expected = stored.resolve(strict=True)
    except FileNotFoundError:
        return []
    matches, entries = [], 0
    for directory, dirs, files in os.walk(snapshot, followlinks=False):
        entries += len(dirs) + len(files)
        if entries > storage_usage.MAX_ENTRIES:
            return []
        for name in files:
            if not name.lower().endswith(".gguf") or "mmproj" in name.lower():
                continue
            pointer = Path(directory) / name
            # Each target must be an actual snapshot symlink. The normal
            # planner below still proves cache ownership and other references.
            if not pointer.is_symlink():
                continue
            try:
                if pointer.resolve(strict=True) == expected:
                    matches.append(pointer)
            except FileNotFoundError:
                continue
    if len(matches) != 1:
        return []
    pointer = matches[0]
    name = pointer.relative_to(snapshot).as_posix()
    if chr(92) in name:
        return []
    ident = downloaded_file_id(artifact["repo"], artifact["source_revision"], name)
    try:
        store.get("downloaded_file", ident)
    except KeyError:
        return [
            {
                "id": ident,
                "revision": 0,
                "repo": artifact["repo"],
                "source_revision": artifact["source_revision"],
                "registered_artifact_id": artifact["id"],
                "name": name,
                "status": "downloaded",
                "sha256": digest,
                "local_path": str(pointer),
            }
        ]
    return []


def _pointers(root, artifact, rows):
    snapshot = root / "snapshots" / artifact["source_revision"]
    if snapshot.resolve() != snapshot:
        raise ValueError("This model’s snapshot is outside managed storage.")
    pointer_by_row = {row["id"]: snapshot / row["name"] for row in rows}
    stored = Path(artifact["local_path"])
    if artifact["format"] == "safetensors":
        if any(p.parent != stored for p in pointer_by_row.values()):
            raise ValueError("The downloaded weights do not match the model snapshot.")
        expected = {
            (stored / name)
            for name in artifact.get("metadata", {}).get("file_sha256", {})
            if name.endswith(".safetensors")
        }
        if not expected or expected != set(pointer_by_row.values()):
            raise ValueError("The Safetensors weight inventory cannot be verified.")
    else:
        shards = artifact.get("metadata", {}).get("shards") or []
        expected = {Path(s["path"]) for s in shards} if shards else {stored}
        # Single-file inspection can store the resolved blob rather than pointer.
        observed = set(pointer_by_row.values())
        if expected != observed and expected != {p.resolve() for p in observed}:
            raise ValueError("The downloaded weights do not match the model paths.")
    return pointer_by_row


def _reference_predicate(blobs, aliases):
    # A shared file may be linked from unrelated repositories. Check whether
    # a saved path depends on these particular repo aliases, not just whether
    # both paths ultimately resolve to the same payload.
    def visits_alias(path):
        for _ in range(16):
            if path in aliases:
                return True
            if not path.is_symlink():
                return False
            path = Path(os.path.abspath(path.parent / path.readlink()))
        return False

    def visit(value):
        if isinstance(value, str) and len(value) < 4096 and "\0" not in value:
            path = Path(value)
            if path.is_absolute():
                try:
                    return visits_alias(path) or path.resolve() in blobs
                except (ValueError, OSError, RuntimeError):
                    return False
        if isinstance(value, list):
            return any(map(visit, value))
        if isinstance(value, dict):
            return any(map(visit, value.values()))
        return False

    return visit


def _external_references(
    store, artifact_id, blobs, allowed_rows, *, aliases=(), detached_artifact=None
):
    visit = _reference_predicate(blobs, aliases)
    embedded = (
        templates.template_from_gguf(
            detached_artifact.get("metadata") or {}, detached_artifact.get("local_path")
        )
        if detached_artifact and detached_artifact.get("format") == "gguf"
        else None
    )
    for kind in (
        "artifact",
        "downloaded_file",
        "deployment",
        "deployment_set",
        "profile",
        "desired",
        "template",
        "runtime",
    ):
        for row in store.list(kind):
            if kind == "artifact" and row["id"] == artifact_id:
                if row.get("format") == "gguf":
                    embedded = templates.template_from_gguf(
                        row.get("metadata") or {}, row.get("local_path")
                    )
                continue
            if kind == "downloaded_file" and row["id"] in allowed_rows:
                continue
            # For this model only, an extracted template's source path is
            # provenance, not a separate file that the template needs to read.
            # Retain the template content and keep checking all other paths.
            if (
                kind == "template"
                and artifact_id is not None
                and row.get("artifact_id") == artifact_id
                and embedded
                and all(
                    row.get(key) == embedded[key]
                    for key in ("kind", "name", "relative_path", "file_path", "content")
                )
            ):
                row = {key: value for key, value in row.items() if key != "file_path"}
            if visit(row):
                return True
    return False


class FileTarget(NamedTuple):
    repo: str
    name: str
    identity: tuple
    link: str | None
    canonical: str | None
    payload_identity: tuple | None
    reclaim: int


def _shared_store():
    try:
        from huggingface_hub.utils import _shared_blobs
    except ImportError:
        return None
    return _shared_blobs


def _target(store, root, pointer, row, *, error):
    """Return the repo-owned blob and optional cache-wide payload behind it."""
    resolved = pointer.resolve()
    if (
        row.get("status") != "downloaded"
        or row.get("local_path") not in {str(pointer), str(resolved)}
        or pointer.parent.resolve() != pointer.parent
        or not pointer.is_symlink()
        or (root / "blobs").resolve() != root / "blobs"
    ):
        raise ValueError(error)
    alias = Path(os.path.abspath(pointer.parent / pointer.readlink()))
    if alias.parent != root / "blobs" or not _HEX.fullmatch(alias.name):
        raise ValueError(error)
    info = alias.lstat()
    if stat.S_ISREG(info.st_mode):
        if alias != resolved:
            raise ValueError(error)
        canonical = link = payload_identity = None
    elif stat.S_ISLNK(info.st_mode):
        shared = _shared_store()
        if (
            shared is None
            or not shared.is_shared_blobs_dir(root.parent / "blobs")
            or shared.shared_blob_target(alias, root.parent) != resolved
            or resolved.parent.resolve() != resolved.parent
        ):
            raise ValueError(error)
        payload = resolved.lstat()
        if (
            not stat.S_ISREG(payload.st_mode)
            or payload.st_nlink != 1
            or payload.st_dev != store.root.stat().st_dev
            or (
                row.get("size_bytes") is not None
                and row["size_bytes"] != payload.st_size
            )
        ):
            raise ValueError("This file is shared outside Menagerie or has changed.")
        canonical, link = str(resolved), str(alias.readlink())
        payload_identity = storage_usage._identity(payload)
    else:
        raise ValueError(error)
    if info.st_nlink != 1 or info.st_dev != store.root.stat().st_dev:
        raise ValueError("This file is shared outside Menagerie or has changed.")
    return alias, FileTarget(
        root.name,
        alias.name,
        storage_usage._identity(info),
        link,
        canonical,
        payload_identity,
        info.st_size if canonical is None else 0,
    )


def _snapshot_references(root, aliases, pointers):
    count = 0

    def fail_walk(exc):
        raise exc

    for directory, dirs, files in os.walk(
        root / "snapshots", followlinks=False, onerror=fail_walk
    ):
        count += len(dirs) + len(files)
        if count > storage_usage.MAX_ENTRIES:
            raise ValueError("This cache has too many entries to check safely.")
        for child in [*dirs, *files]:
            other = Path(directory) / child
            if (
                other not in pointers
                and other.is_symlink()
                and (
                    child in dirs
                    or Path(os.path.abspath(other.parent / other.readlink())) in aliases
                )
            ):
                raise ValueError("Another model version still uses this file.")


def _shared_reclaim_estimate(
    store, hub, alias, target, artifact_id, rows, *, detached_artifact=None
):
    if target.canonical is None:
        return target
    canonical = Path(target.canonical)
    if _external_references(
        store, artifact_id, {canonical}, rows, detached_artifact=detached_artifact
    ):
        return target
    shared = _shared_store()
    if shared is None:
        return target
    expected = shared.expected_shared_blob_freed_size(
        canonical, blob_paths_to_delete={alias}, cache_dir=hub
    )
    if expected and not _other_shared_aliases(shared, hub, canonical, ignore=alias):
        return target._replace(reclaim=expected)
    return target


def _other_shared_aliases(shared, hub, canonical, *, ignore=None):
    # The Hub manifest gives quick attribution, but an old or incomplete
    # manifest must not let us delete a still-linked payload.
    count = 0
    for repo in hub.iterdir():
        count += 1
        if count > storage_usage.MAX_ENTRIES:
            return True
        if not repo.name.startswith(("models--", "datasets--", "spaces--")):
            continue
        if repo.is_symlink():
            return True
        blobs = repo / "blobs"
        if blobs.is_symlink():
            return True
        if not blobs.is_dir():
            continue
        for path in blobs.iterdir():
            count += 1
            if count > storage_usage.MAX_ENTRIES:
                return True
            if path != ignore and shared.shared_blob_target(path, hub) == canonical:
                return True
    return False


def _sweep_shared_payload(
    store,
    shared,
    hub,
    canonical,
    identity,
    artifact_id=None,
    removed_rows=(),
    *,
    detached_artifact=None,
):
    # Coordinate with the Hub downloader's per-payload lock. Use a directory
    # handle for unlink rather than following paths supplied by the filesystem.
    with ExitStack() as stack:
        fd, _ = storage_usage.open_storage_dir(
            stack, store.root, ("models", "hf", "blobs", canonical.parent.name)
        )
        lock = getattr(shared, "_shared_blob_lock", None)
        references = getattr(shared, "_read_valid_manifest_references", None)
        if lock is None or references is None:
            return 0
        with lock(canonical):
            if not os.path.samestat(os.fstat(fd), canonical.parent.lstat()):
                return 0
            info = os.stat(canonical.name, dir_fd=fd, follow_symlinks=False)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or storage_usage._identity(info) != identity
                or references(canonical, hub) != set()
                or _external_references(
                    store,
                    artifact_id,
                    {canonical},
                    removed_rows,
                    detached_artifact=detached_artifact,
                )
                or _other_shared_aliases(shared, hub, canonical)
            ):
                return 0
            os.unlink(canonical.name, dir_fd=fd)
            # The manifest is side metadata for the same payload and lock.
            try:
                os.unlink(canonical.name + ".refs", dir_fd=fd)
            except OSError:
                pass
            return info.st_size


def _remove_locked(
    store,
    handles,
    *,
    weight_artifact=None,
    weight_rows=(),
    weight_files=(),
    detached_artifact=None,
):
    removed = size = 0
    reclaim = {}
    for fd, target in handles:
        try:
            if (
                storage_usage._identity(
                    os.stat(target.name, dir_fd=fd, follow_symlinks=False)
                )
                != target.identity
            ):
                continue
            os.unlink(target.name, dir_fd=fd)
        except OSError:
            continue
        removed += 1
        if target.canonical:
            canonical = Path(target.canonical)
            if target in weight_files:
                reclaim[canonical] = (
                    target.payload_identity,
                    weight_artifact,
                    weight_rows,
                )
            else:
                reclaim.setdefault(
                    canonical,
                    (
                        target.payload_identity,
                        getattr(store, "deleting_artifact_id", None),
                        (),
                    ),
                )
        else:
            size += target.reclaim
    if reclaim and (shared := _shared_store()):
        hub = store.root / "models" / "hf"
        for canonical, (identity, artifact_id, removed_rows) in reclaim.items():
            try:
                size += _sweep_shared_payload(
                    store,
                    shared,
                    hub,
                    canonical,
                    identity,
                    artifact_id,
                    removed_rows,
                    detached_artifact=detached_artifact,
                )
            except (OSError, RuntimeError, ValueError):
                # Safer to retain the payload than to guess at references.
                continue
    return {"removed": removed, "bytes": size, "skipped": len(handles) - removed}


def detached_artifact(store, ident):
    """Recover the last pinned manifest without restoring a removed model."""
    try:
        store.get("artifact", ident)
    except KeyError:
        pass
    else:
        raise ValueError("This model is still installed.")
    history = store.history("artifact", ident)
    if not history or history[0].get("source") != "huggingface":
        raise ValueError("No managed download record was found for this model.")
    return history[0]


def plan(store, artifact, *, detached=False):
    if not storage_usage.partial_cleanup_supported():
        raise ValueError("Model file removal is not supported on this host.")
    rows = _rows(store, artifact)
    missing = artifact.get("storage_missing") or []
    if missing and set(missing) != {row["id"] for row in rows}:
        raise ValueError("The model’s pinned restore inventory has changed.")
    repo, root = _root(store, artifact)
    pointers = _pointers(root, artifact, rows)
    candidates = {}
    row_ids = {row["id"] for row in rows}
    for row in rows:
        pointer = pointers[row["id"]]
        target_row = row
        if missing:
            # The first attempt marks the whole set missing before unlinking.
            # On retry, prove any leftovers with the normal managed-file
            # checks. Already absent files never enter the deletion set.
            if row.get("status") != "not_downloaded":
                raise ValueError("The model’s pinned restore inventory has changed.")
            try:
                pointer.stat()
            except FileNotFoundError:
                continue
            target_row = row | {"status": "downloaded"}
        if detached:
            # A previous removal may already have reclaimed part of this bundle.
            try:
                pointer.stat()
            except FileNotFoundError:
                continue
        alias, target = _target(
            store,
            root,
            pointer,
            target_row,
            error="Menagerie could not verify these downloaded weights.",
        )
        if missing and alias.name != row["sha256"]:
            raise ValueError("A remaining file no longer matches its pinned digest.")
        if alias in candidates:
            raise ValueError("The selected entries share a file in this model.")
        candidates[alias] = target
    if not candidates:
        raise ValueError("No downloaded weights remain to remove.")
    _snapshot_references(root, set(candidates), set(pointers.values()))
    plain = {path for path, target in candidates.items() if not target.canonical}
    aliases = set(candidates) - plain
    if _external_references(
        store,
        artifact["id"],
        plain,
        row_ids,
        aliases=aliases,
        detached_artifact=artifact if detached else None,
    ):
        raise ValueError("Another model or deployment still uses these weights.")
    files = sorted(
        _shared_reclaim_estimate(
            store,
            root.parent,
            alias,
            target,
            artifact["id"],
            row_ids,
            detached_artifact=artifact if detached else None,
        )
        for alias, target in candidates.items()
    )
    token = hashlib.sha256(
        encode([artifact["revision"], files, rows, detached]).encode()
    ).hexdigest()
    names = [
        d["name"]
        for d in store.list("deployment")
        if d.get("profile_snapshot", {}).get("artifact_id") == artifact["id"]
    ]
    return (
        {
            "bytes": sum(target.reclaim for target in files),
            "deployments": names,
            "token": token,
        },
        rows,
        files,
    )


def remove(store, artifact, token, *, detached=False):
    if detached:
        artifact = detached_artifact(store, artifact["id"])
    preview, rows, files = plan(store, artifact, detached=detached)
    if not hmac.compare_digest(preview["token"], token):
        raise ValueError("The file set changed. Review the removal again.")
    with ExitStack() as stack:
        handles = [
            (
                storage_usage.lock_blob(
                    stack,
                    store.root,
                    target.repo,
                    target.name,
                    target.identity,
                    link_target=target.link,
                ),
                target,
            )
            for target in files
        ]
        if detached:
            _, root = _root(store, artifact)
            pointers = _pointers(root, artifact, rows)
            result = _remove_locked(
                store,
                handles,
                weight_artifact=artifact["id"],
                weight_rows={row["id"] for row in rows},
                weight_files=set(files),
                detached_artifact=artifact,
            )
            with store.transaction() as conn:
                for row in rows:
                    try:
                        pointers[row["id"]].stat()
                    except FileNotFoundError:
                        if row.get("status") == "downloaded":
                            store.put(
                                "downloaded_file",
                                row | {"status": "not_downloaded", "error": None},
                                expected=row["revision"],
                                historical=False,
                                c=conn,
                            )
            return result
        # Persist the restore point before any unlink, including if deletion is
        # interrupted or only some files can be reclaimed.
        with store.transaction() as conn:
            store.put(
                "artifact",
                artifact | {"storage_missing": [row["id"] for row in rows]},
                expected=artifact["revision"],
                c=conn,
            )
            for row in rows:
                store.put(
                    "downloaded_file",
                    row | {"status": "not_downloaded", "error": None},
                    expected=row["revision"],
                    historical=False,
                    c=conn,
                )
        return _remove_locked(
            store,
            handles,
            weight_artifact=artifact["id"],
            weight_rows={row["id"] for row in rows},
            weight_files=set(files),
        )


def companion_rows(artifact, acquired):
    if artifact.get("source") != "huggingface" or not artifact.get("repo"):
        return []
    return [
        row
        for row in acquired
        if artifact.get("source_revision")
        and row.get("repo") == artifact["repo"]
        and row.get("source_revision") == artifact["source_revision"]
        and (
            row.get("role") in {"projector", "draft-head"}
            or "mmproj" in row.get("name", "").lower()
        )
        and row.get("name", "").lower().endswith((".gguf", ".mmproj"))
    ]


def detected_projector(artifact, companion_files, weight_names):
    """Project a uniquely matched, still-installed projector into the wizard."""
    if artifact.get("format") != "gguf" or not weight_names:
        return None
    metadata = artifact.get("metadata") or {}
    dependencies = (metadata.get("discovery") or {}).get("dependencies") or []
    matched = {
        dep["name"]: dep
        for dep in dependencies
        if dep.get("kind") == "projector"
        and dep.get("name")
        and weight_names.issubset(dep.get("matched_weights") or [])
    }
    candidates = []
    for row in companion_files:
        path = row.get("local_path")
        # Earlier standalone downloads can lack an explicit role. The pinned
        # dependency match still has to identify the exact name as a projector.
        if (
            row.get("role") not in (None, "projector")
            or row.get("status") != "downloaded"
            or not _DIGEST.fullmatch(row.get("sha256") or "")
            or not path
            or not Path(path).is_file()
            or row.get("name") not in matched
        ):
            continue
        candidates.append(
            {
                "name": row["name"],
                "path": path,
                "sha256": row["sha256"],
                "size": row.get("size_bytes"),
                "modalities": matched[row["name"]].get("modalities", []),
            }
        )
    return candidates[0] if len(candidates) == 1 else None


class DeletingModel:
    """Ignore only deployment records explicitly included in the same deletion."""

    def __init__(self, store, deployments, artifact_id):
        self.store = store
        self.deleting_artifact_id = artifact_id
        self.deployments = frozenset(deployments)

    def __getattr__(self, attr):
        return getattr(self.store, attr)

    def list(self, kind, c=None):
        rows = self.store.list(kind, c)
        if kind == "deployment":
            return [row for row in rows if row["id"] not in self.deployments]
        return rows


class FileInUse(ValueError):
    def __init__(self, deployments):
        super().__init__(
            "This file is used by a deployment."
            if len(deployments) == 1
            else "This file is used by multiple deployments."
        )
        self.deployments = deployments


def deletion_companion_rows(artifact, acquired):
    rows = companion_rows(artifact, acquired)
    if artifact.get("format") == "safetensors":
        known = {row["id"] for row in rows}
        rows += [
            row
            for row in acquired
            if row["id"] not in known
            and row.get("registered_artifact_id") == artifact["id"]
            and row.get("repo") == artifact.get("repo")
            and row.get("source_revision") == artifact.get("source_revision")
            and not row.get("name", "").lower().endswith(".safetensors")
        ]
    return rows


def _companion_plan(store, artifact, row):
    if not storage_usage.partial_cleanup_supported():
        raise ValueError("Managed file removal is unavailable on this host.")
    if (
        not _REPO.fullmatch(artifact.get("repo") or "")
        or not _REVISION.fullmatch(artifact.get("source_revision") or "")
        or not _DIGEST.fullmatch(row.get("sha256") or "")
    ):
        raise ValueError("The pinned download could not be verified.")
    name = row["name"]
    rel = PurePosixPath(name)
    if rel.is_absolute() or ".." in rel.parts or rel.as_posix() != name or "\\" in name:
        raise ValueError("The download path could not be verified.")
    repo, root = _root(store, artifact)
    pointer = root / "snapshots" / artifact["source_revision"] / rel
    alias, target = _target(
        store,
        root,
        pointer,
        row,
        error="Menagerie could not verify this downloaded file.",
    )
    _snapshot_references(root, {alias}, {pointer})
    allowed = {row["id"]}
    blobs = {alias} if target.canonical is None else set()
    aliases = {alias} if target.canonical is not None else set()
    uses_file = _reference_predicate(blobs, aliases)
    dependencies = [
        {"id": deployment["id"], "name": deployment["name"]}
        for deployment in store.list("deployment")
        if uses_file(deployment)
    ]
    if dependencies:
        raise FileInUse(dependencies)
    retiring = getattr(store, "deleting_artifact_id", None)
    if _external_references(store, retiring, blobs, allowed, aliases=aliases):
        raise ValueError("A saved model configuration still uses this file.")
    return _shared_reclaim_estimate(
        store, root.parent, alias, target, retiring, allowed
    )


def standalone_companion(store, ident):
    """Identify an owned, pinned companion from its download record alone."""
    row = store.get("downloaded_file", ident)
    subject = {
        "source": "huggingface",
        "repo": row.get("repo"),
        "source_revision": row.get("source_revision"),
        "revision": row["revision"],
    }
    if ident == "weights" or not companion_rows(subject, [row]):
        raise ValueError("This file is not a managed companion.")
    return subject


def batch_plan(store, artifact, selected):
    selected = sorted(set(selected))
    if not selected or len(selected) > 128:
        raise ValueError("Select between 1 and 128 file entries.")
    list_companions = (
        deletion_companion_rows
        if getattr(store, "deleting_artifact_id", None)
        else companion_rows
    )
    companions = {
        r["id"]: r for r in list_companions(artifact, store.list("downloaded_file"))
    }
    allowed, blocked, changes = [], [], []
    for ident in selected:
        row = companions.get(ident)
        name = (
            "Model weights"
            if ident == "weights"
            else row["name"]
            if row
            else "Unknown file"
        )
        try:
            if ident == "weights":
                review, rows, files = plan(store, artifact)
            elif row:
                rows = [row]
                files = [_companion_plan(store, artifact, row)]
            else:
                raise ValueError("This file is not in the model’s managed inventory.")
            allowed.append(
                {
                    "id": ident,
                    "name": name,
                    "bytes": sum(target.reclaim for target in files),
                }
            )
            changes.append((ident, rows, files))
        except (OSError, RuntimeError, ValueError) as exc:
            blocked.append(
                {
                    "id": ident,
                    "name": name,
                    "reason": str(exc)
                    if isinstance(exc, ValueError)
                    else "File state could not be verified.",
                    **(
                        {"deployments": exc.deployments}
                        if isinstance(exc, FileInUse)
                        else {}
                    ),
                }
            )
    token = hashlib.sha256(
        encode([artifact["revision"], allowed, blocked, changes]).encode()
    ).hexdigest()
    return {"allowed": allowed, "blocked": blocked, "token": token}, changes


def batch_remove(store, artifact, selected, token):
    plan, changes = batch_plan(store, artifact, selected)
    if not changes or not hmac.compare_digest(plan["token"], token):
        raise ValueError("The file set changed. Review the removal again.")
    with ExitStack() as stack:
        handles = [
            (
                storage_usage.lock_blob(
                    stack,
                    store.root,
                    target.repo,
                    target.name,
                    target.identity,
                    link_target=target.link,
                ),
                target,
            )
            for _, _, files in changes
            for target in files
        ]
        with store.transaction() as conn:
            for ident, rows, _ in changes:
                if ident == "weights":
                    store.put(
                        "artifact",
                        artifact | {"storage_missing": [r["id"] for r in rows]},
                        expected=artifact["revision"],
                        c=conn,
                    )
                for row in rows:
                    store.put(
                        "downloaded_file",
                        row | {"status": "not_downloaded", "error": None},
                        expected=row["revision"],
                        historical=False,
                        c=conn,
                    )
        weights = next(
            ((rows, files) for ident, rows, files in changes if ident == "weights"),
            ([], []),
        )
        result = _remove_locked(
            store,
            handles,
            weight_artifact=artifact["id"] if weights[0] else None,
            weight_rows={row["id"] for row in weights[0]},
            weight_files=set(weights[1]),
        )
        if result["skipped"]:
            # Weights retain their reviewed restore manifest. An unlinked
            # companion must not become unmanageable on retry if unlink failed.
            with store.transaction() as conn:
                for entry, rows, files in changes:
                    if entry == "weights":
                        continue
                    for row, target in zip(rows, files, strict=True):
                        if os.path.lexists(
                            store.root
                            / "models"
                            / "hf"
                            / target.repo
                            / "blobs"
                            / target.name
                        ):
                            store.put(
                                "downloaded_file",
                                row,
                                expected=row["revision"] + 1,
                                historical=False,
                                c=conn,
                            )
        return result


async def restore(jobs, ident, artifact):
    import asyncio

    store = jobs.store
    current = store.get("artifact", artifact["id"])
    rows = _rows(store, current)
    if set(current.get("storage_missing") or []) != {row["id"] for row in rows}:
        raise ValueError("The pinned restore point no longer matches.")
    _, root = _root(store, current)
    pointers = _pointers(root, current, rows)
    # Verify the whole set before advertising the model as ready.
    for row in rows:
        jobs.progress(ident, f"Restoring {row['name']}")
        path = await jobs.transfer(
            ident,
            "file",
            repo_id=current["repo"],
            revision=current["source_revision"],
            filename=row["name"],
            cache_dir=str(root.parent),
            report=lambda data: jobs.progress(ident, f"Restoring {row['name']}", data),
        )
        if Path(path).resolve() != pointers[row["id"]].resolve():
            raise ValueError("The download returned an unexpected file location.")
        if await asyncio.to_thread(adapters.file_hash, path) != row["sha256"]:
            raise ValueError(
                "The restored model file did not match its pinned checksum."
            )
    with store.transaction() as conn:
        for row in rows:
            store.put(
                "downloaded_file",
                row | {"status": "downloaded", "error": None},
                expected=row["revision"],
                historical=False,
                c=conn,
            )
        update = dict(current)
        del update["storage_missing"]
        store.put("artifact", update, expected=current["revision"], c=conn)
    return {"artifact_id": current["id"]}
