"""Remove only attributable, pinned weights in the instance-owned Hub cache."""

import hashlib
import hmac
import os
import re
import stat
from contextlib import ExitStack
from pathlib import Path, PurePosixPath

from . import adapters, storage_usage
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
    if not rows or len(rows) > 128:
        raise ValueError("The model’s pinned file inventory is incomplete.")
    return sorted(rows, key=lambda row: row["name"])


def _root(store, artifact):
    repo = "models--" + artifact["repo"].replace("/", "--")
    root = store.root / "models" / "hf" / repo
    if root.resolve() != root:
        raise ValueError("This model’s cache is outside managed storage.")
    return repo, root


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


def _external_references(store, artifact_id, blobs, allowed_rows):
    def visit(value):
        if isinstance(value, str) and len(value) < 4096 and "\0" not in value:
            path = Path(value)
            if path.is_absolute():
                try:
                    return path.resolve() in blobs
                except (ValueError, OSError, RuntimeError):
                    return False
        if isinstance(value, list):
            return any(map(visit, value))
        if isinstance(value, dict):
            return any(map(visit, value.values()))
        return False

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
                continue
            if kind == "downloaded_file" and row["id"] in allowed_rows:
                continue
            if visit(row):
                return True
    return False


def plan(store, artifact):
    if not storage_usage.partial_cleanup_supported():
        raise ValueError("Model file removal is not supported on this host.")
    if artifact.get("storage_missing"):
        raise ValueError("This model is already waiting for a download.")
    rows = _rows(store, artifact)
    repo, root = _root(store, artifact)
    pointers = _pointers(root, artifact, rows)
    candidates = {}
    for row in rows:
        pointer = pointers[row["id"]]
        blob = pointer.resolve()
        if (
            row["status"] != "downloaded"
            or row.get("local_path") not in {str(pointer), str(blob)}
            or pointer.parent.resolve() != pointer.parent
            or not pointer.is_symlink()
            or blob.parent != root / "blobs"
            or not _HEX.fullmatch(blob.name)
        ):
            raise ValueError("Menagerie could not verify ownership of these weights.")
        info = blob.lstat()
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or blob in candidates
            or info.st_dev != store.root.stat().st_dev
        ):
            raise ValueError(
                "Some weights are shared or stored outside the managed volume."
            )
        candidates[blob] = storage_usage._identity(info)
    if any(
        entry.get("data", {}).get("artifact_id") == artifact["id"]
        for desired in store.list("desired")
        for entry in desired.get("rows", [])
    ):
        raise ValueError("A pending configuration still uses this model.")
    allowed = set(pointers.values())
    checked = 0

    def fail_walk(exc):
        raise exc

    for directory, dirs, files in os.walk(
        root / "snapshots", followlinks=False, onerror=fail_walk
    ):
        checked += len(dirs) + len(files)
        if checked > storage_usage.MAX_ENTRIES:
            raise ValueError("This cache has too many entries to check safely.")
        for name in [*dirs, *files]:
            pointer = Path(directory) / name
            if (
                pointer not in allowed
                and pointer.is_symlink()
                and pointer.resolve() in candidates
            ):
                raise ValueError("Another snapshot still uses these weights.")
    if _external_references(store, artifact["id"], candidates, pointers):
        raise ValueError("Another model or configuration still uses these weights.")
    files = sorted(
        (repo, path.name, signature) for path, signature in candidates.items()
    )
    token = hashlib.sha256(
        encode([artifact["revision"], files, rows]).encode()
    ).hexdigest()
    names = [
        d["name"]
        for d in store.list("deployment")
        if d.get("profile_snapshot", {}).get("artifact_id") == artifact["id"]
    ]
    return (
        {
            "bytes": sum(info[2] for _, _, info in files),
            "deployments": names,
            "token": token,
        },
        rows,
        files,
    )


def remove(store, artifact, token):
    preview, rows, files = plan(store, artifact)
    if not hmac.compare_digest(preview["token"], token):
        raise ValueError("The file set changed. Review the removal again.")
    with ExitStack() as stack:
        handles = [
            (storage_usage.lock_blob(stack, store.root, repo, name, info), name)
            for repo, name, info in files
        ]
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
        removed = size = 0
        for (descriptor, name), (_, _, info) in zip(handles, files):
            try:
                if (
                    storage_usage._identity(
                        os.stat(name, dir_fd=descriptor, follow_symlinks=False)
                    )
                    != info
                ):
                    continue
                os.unlink(name, dir_fd=descriptor)
            except OSError:
                continue
            removed += 1
            size += info[2]
    return {"removed": removed, "bytes": size, "skipped": len(files) - removed}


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
    blob = pointer.resolve()
    if (
        row.get("status") != "downloaded"
        or row.get("local_path") not in {str(pointer), str(blob)}
        or pointer.parent.resolve() != pointer.parent
        or not pointer.is_symlink()
        or blob.parent != root / "blobs"
        or not _HEX.fullmatch(blob.name)
    ):
        raise ValueError("Menagerie could not verify ownership of this file.")
    info = blob.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_nlink != 1
        or info.st_dev != store.root.stat().st_dev
    ):
        raise ValueError("This file is shared or stored outside the managed volume.")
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
            if other != pointer and other.is_symlink() and other.resolve() == blob:
                raise ValueError("Another snapshot still uses this file.")
    # Check the current artifact as well: a selected default is a reference too.
    if _external_references(store, None, {blob}, {row["id"]}):
        raise ValueError("A model or deployment still references this file.")
    return (repo, blob.name, storage_usage._identity(info))


def batch_plan(store, artifact, selected):
    selected = sorted(set(selected))
    if not selected or len(selected) > 128:
        raise ValueError("Select between 1 and 128 file entries.")
    companions = {
        r["id"]: r for r in companion_rows(artifact, store.list("downloaded_file"))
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
                {"id": ident, "name": name, "bytes": sum(f[2][2] for f in files)}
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
            (storage_usage.lock_blob(stack, store.root, repo, name, info), name, info)
            for _, _, files in changes
            for repo, name, info in files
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
        count = size = 0
        for fd, name, info in handles:
            try:
                if (
                    storage_usage._identity(
                        os.stat(name, dir_fd=fd, follow_symlinks=False)
                    )
                    != info
                ):
                    continue
                os.unlink(name, dir_fd=fd)
            except OSError:
                continue
            count += 1
            size += info[2]
    return {"removed": count, "bytes": size, "skipped": len(handles) - count}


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
