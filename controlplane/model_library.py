"""Named, zero-copy entries for positively identified instance-owned Hub files."""

import os
import re
import stat
from contextlib import ExitStack
from pathlib import Path, PurePosixPath

_PART = re.compile(r"[A-Za-z0-9_.-]+")
_REVISION = re.compile(r"[a-f0-9]{40}")


def _relative(name):
    if not isinstance(name, str) or not name or "\\" in name or "\0" in name:
        return None
    path = PurePosixPath(name)
    if (
        path.is_absolute()
        or path.as_posix() != name
        or any(part in {"", ".", ".."} or ":" in part for part in path.parts)
    ):
        return None
    return path.parts


def _identity(repo, revision):
    if not isinstance(repo, str) or not _REVISION.fullmatch(revision or ""):
        return None
    parts = repo.split("/")
    if len(parts) == 2 and all(
        _PART.fullmatch(part) and part not in {".", ".."} for part in parts
    ):
        return (*parts, revision)
    return None


def _legacy_candidates(artifact, jobs):
    if artifact.get("source") != "huggingface":
        return
    path = artifact.get("local_path")
    if not path:
        return
    metadata = artifact.get("metadata") or {}
    if artifact.get("format") == "safetensors":
        for name in metadata.get("file_sha256") or {}:
            if _relative(name):
                yield name, str(Path(path) / name)
        return
    if shards := metadata.get("shards"):
        for shard in shards:
            if shard.get("name") and shard.get("path"):
                yield shard["name"], shard["path"]
        return
    # Older single-file models retained a pinned completed download job even
    # when the artifact itself only stored the content hash and blob path.
    matching = {
        job["filename"]
        for job in jobs
        if job.get("state") == "SUCCEEDED"
        and isinstance(job.get("filename"), str)
        and job["filename"].lower().endswith(".gguf")
        and job.get("repo") == artifact.get("repo")
        and isinstance(result := job.get("result"), dict)
        and result.get("id") == artifact["id"]
        and result.get("source_revision") == artifact.get("source_revision")
        and result.get("local_path") == path
        and result.get("sha256") == artifact.get("sha256")
        and artifact.get("sha256")
    }
    if len(matching) == 1:
        yield matching.pop(), path


def _open_dir(parent, name):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    return os.open(name, flags, dir_fd=parent)


def _project(root, parts, source, *, available):
    """Create or retire one exact link; never replace caller-owned content."""
    if not (
        hasattr(os, "O_NOFOLLOW")
        and os.symlink in os.supports_dir_fd
        and os.open in os.supports_dir_fd
    ):
        return False
    library = root.joinpath(*parts)
    relative = os.path.relpath(source, library.parent)
    with ExitStack() as stack:
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, fd)
        device = os.fstat(fd).st_dev
        for part in parts[:-1]:
            fd = _open_dir(fd, part)
            stack.callback(os.close, fd)
            if os.fstat(fd).st_dev != device:
                return False
        leaf = parts[-1]
        try:
            current = os.readlink(leaf, dir_fd=fd)
        except FileNotFoundError:
            if available:
                os.symlink(relative, leaf, dir_fd=fd)
                return True
        except OSError:
            return False
        else:
            if current != relative:
                return False
            if not available:
                os.unlink(leaf, dir_fd=fd)
                return True
    return False


def sync(store, *, artifact_id=None, repo=None):
    """Maintain generated names without moving bytes or editing registry records."""
    cache = store.root / "models" / "hf"
    if not (
        hasattr(os, "O_NOFOLLOW")
        and os.symlink in os.supports_dir_fd
        and os.open in os.supports_dir_fd
        and cache.resolve() == cache
        and cache.is_dir()
    ):
        return 0
    artifacts = {a["id"]: a for a in store.list("artifact")}
    jobs = store.list("job")
    entries = {}

    def collect(row_repo, revision, name, path, owner):
        artifact = artifacts.get(owner, {})
        if artifact_id is not None and artifact_id != owner:
            return
        if repo is not None and repo != row_repo:
            return
        prefix, rel = _identity(row_repo, revision), _relative(name)
        if not prefix or not rel or not isinstance(path, str):
            return
        source = Path(path)
        if not source.is_absolute():
            return
        try:
            resolved = source.resolve()
        except (OSError, RuntimeError, ValueError):
            return
        if not source.is_relative_to(cache) or not resolved.is_relative_to(cache):
            return
        try:
            present = stat.S_ISREG(resolved.lstat().st_mode)
        except OSError:
            present = False
        # Only named weights are removed from the library when explicitly
        # removed. Other links are never deleted just because an FS read fails.
        remove = (
            not present
            and artifact.get("storage_missing")
            and name.lower().endswith((".gguf", ".safetensors"))
        )
        parts = ("models", "library", *prefix, *rel)
        if present or remove:
            entries.setdefault(parts, set()).add((resolved, present))

    for row in store.list("downloaded_file"):
        if row.get("status") == "downloaded" or artifacts.get(
            row.get("registered_artifact_id"), {}
        ).get("storage_missing"):
            collect(
                row.get("repo"),
                row.get("source_revision"),
                row.get("name"),
                row.get("local_path"),
                row.get("registered_artifact_id"),
            )
    for a in artifacts.values():
        if a.get("id") == artifact_id or (
            artifact_id is None and (repo is None or a.get("repo") == repo)
        ):
            for name, path in _legacy_candidates(a, jobs):
                collect(a.get("repo"), a.get("source_revision"), name, path, a["id"])

    changed = 0
    for parts, alternatives in entries.items():
        if len(alternatives) != 1:
            continue
        [(source, present)] = alternatives
        try:
            changed += _project(store.root, parts, source, available=present)
        except OSError:
            # A collision, unavailable link primitive, or read-only directory
            # must not invalidate an otherwise successful download.
            continue
    return changed
