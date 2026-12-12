"""Bounded, read-only inventory of files under Menagerie's own storage roots."""

import hashlib
import hmac
import json
import os
import re
import shutil
import stat
import time
from contextlib import ExitStack
from pathlib import Path

CATEGORIES = {"models": "models", "engines": "engines", "cache": "cache"}
MAX_ENTRIES = 50_000


def impact_token(file_token, rows, stopping):
    return hashlib.sha256(
        json.dumps([file_token, sorted(rows), sorted(stopping)]).encode()
    ).hexdigest()


def _linked(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0)
        & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


def overview(root, *, limit=MAX_ENTRIES, inventory=None):
    totals = dict.fromkeys((*CATEGORIES, "partial_downloads"), 0)
    counted = set()
    entries = 0
    incomplete = set()

    def walk(directory, category, device):
        nonlocal entries
        try:
            info = directory.lstat()
            if _linked(info) or info.st_dev != device:
                incomplete.add(category)
                return
            if not stat.S_ISDIR(info.st_mode):
                incomplete.add(category)
                return
            with os.scandir(directory) as children:
                for child in children:
                    if entries >= limit:
                        incomplete.add(category)
                        return
                    entries += 1
                    try:
                        info = child.stat(follow_symlinks=False)
                    except OSError:
                        incomplete.add(category)
                        continue
                    if _linked(info):
                        continue
                    if info.st_dev != device:
                        incomplete.add(category)
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        walk(directory / child.name, category, device)
                    elif stat.S_ISREG(info.st_mode):
                        key = (info.st_dev, info.st_ino)
                        if info.st_ino:
                            if key in counted:
                                continue
                            counted.add(key)
                        relative = (directory / child.name).relative_to(root).parts
                        target = (
                            "partial_downloads"
                            if len(relative) == 5
                            and relative[:2] == ("models", "hf")
                            and relative[2].startswith("models--")
                            and relative[3] == "blobs"
                            and child.name.endswith(".incomplete")
                            else category
                        )
                        totals[target] += info.st_size
                        if inventory is not None:
                            inventory.add(target, relative, info.st_size)
        except (OSError, RecursionError):
            incomplete.add(category)

    root_device = root.stat().st_dev
    for kind, folder in CATEGORIES.items():
        directory = root / folder
        try:
            directory.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            incomplete.add(kind)
            continue
        walk(directory, kind, root_device)
    if "models" in incomplete:
        incomplete.add("partial_downloads")
    try:
        disk = shutil.disk_usage(root)
        total, free = disk.total, disk.free
    except OSError:
        total, free = None, None
    return {
        "categories": [
            {"id": kind, "bytes": size, "complete": kind not in incomplete}
            for kind, size in totals.items()
        ],
        "volume": {"total_bytes": total, "free_bytes": free},
        **({"items": inventory.rows()} if inventory is not None else {}),
        "named_library": (
            "models/library"
            if hasattr(os, "O_NOFOLLOW") and os.symlink in os.supports_dir_fd
            else None
        ),
    }


def partial_cleanup_supported():
    # Fail closed until the deletion path has equivalent handle-based
    # protections on Windows.
    return hasattr(os, "O_NOFOLLOW") and os.unlink in os.supports_dir_fd


def _partial_candidates(root, now):
    hub = root / "models" / "hf"
    if hub.resolve() != hub or not hub.is_dir():
        return []
    candidates = []
    checked = 0
    # Only ordinary HF blob names; random Xet work files are not ours to infer.
    with os.scandir(hub) as repos:
        for repo in repos:
            checked += 1
            if checked > MAX_ENTRIES:
                return candidates
            if not re.fullmatch(r"models--[A-Za-z0-9_.-]+", repo.name):
                continue
            if not repo.is_dir(follow_symlinks=False):
                continue
            blobs = hub / repo.name / "blobs"
            if blobs.resolve() != blobs or not blobs.is_dir():
                continue
            with os.scandir(blobs) as files:
                for file in files:
                    checked += 1
                    if checked > MAX_ENTRIES or len(candidates) >= 128:
                        return candidates
                    if not re.fullmatch(
                        r"(?:[0-9a-f]{40}|[0-9a-f]{64})\.incomplete", file.name
                    ):
                        continue
                    try:
                        info = file.stat(follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if (
                        stat.S_ISREG(info.st_mode)
                        and info.st_nlink == 1
                        and info.st_mtime < now - 86400
                    ):
                        candidates.append((repo.name, file.name, _identity(info)))
    return candidates


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)


def references(store):
    """Protect any registry path that resolves to a partial download."""
    blocked = set()

    def visit(value):
        if isinstance(value, dict):
            for item in value.values():
                visit(item)
        elif isinstance(value, list):
            for item in value:
                visit(item)
        elif isinstance(value, str) and len(value) < 4096 and "\0" not in value:
            path = Path(value)
            if path.is_absolute():
                try:
                    resolved = path.resolve()
                except (OSError, RuntimeError, ValueError):
                    return
                if resolved.name.endswith(".incomplete"):
                    blocked.add(resolved)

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
            visit(row)
    return blocked


def partial_plan(root, blocked=()):

    supported = partial_cleanup_supported()
    candidates = sorted(_partial_candidates(root, time.time())) if supported else []
    candidates = [
        entry
        for entry in candidates
        if root / "models" / "hf" / entry[0] / "blobs" / entry[1] not in blocked
    ]
    token = hashlib.sha256(json.dumps(candidates).encode()).hexdigest()
    return {
        "supported": supported,
        "count": len(candidates),
        "bytes": sum(info[2] for _, _, info in candidates),
        "token": token,
    }, candidates


def open_storage_dir(stack, root, parts):
    """Open an instance-owned directory without following component symlinks."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    descriptor = os.open(root, flags)
    stack.callback(os.close, descriptor)
    device = os.fstat(descriptor).st_dev
    for part in parts:
        descriptor = os.open(part, flags, dir_fd=descriptor)
        stack.callback(os.close, descriptor)
        if os.fstat(descriptor).st_dev != device:
            raise OSError("Storage crosses a filesystem boundary")
    return descriptor, device


def lock_blob(stack, root, repo, name, prior, *, link_target=None):
    """Return a managed blobs directory handle while holding the Hub file lock."""
    import fcntl

    folders = ("models", "hf")
    blobs, device = open_storage_dir(stack, root, (*folders, repo, "blobs"))
    locks, _ = open_storage_dir(stack, root, (*folders, ".locks", repo))
    lock_name = name.removesuffix(".incomplete") + ".lock"
    lock = os.open(
        lock_name,
        os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
        0o600,
        dir_fd=locks,
    )
    stack.callback(os.close, lock)
    if not stat.S_ISREG(os.fstat(lock).st_mode):
        raise OSError("Hub lock is not a regular file")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if not os.path.samestat(
        os.fstat(lock), os.stat(lock_name, dir_fd=locks, follow_symlinks=False)
    ):
        raise OSError("Hub lock changed")
    info = os.stat(name, dir_fd=blobs, follow_symlinks=False)
    if (
        info.st_dev != device
        or info.st_nlink != 1
        or _identity(info) != prior
        or (
            not stat.S_ISREG(info.st_mode)
            if link_target is None
            else not stat.S_ISLNK(info.st_mode)
            or os.readlink(name, dir_fd=blobs) != link_target
        )
    ):
        raise OSError("Managed file changed")
    return blobs


def clear_partials(root, expected, blocked=()):
    if not partial_cleanup_supported():
        raise ValueError("Partial download cleanup is unavailable on this host")
    plan, candidates = partial_plan(root, blocked)
    if not hmac.compare_digest(plan["token"], expected):
        raise ValueError("Storage changed. Review the files again before clearing.")
    removed = size = 0
    for repo, name, prior in candidates:
        try:
            with ExitStack() as stack:
                blobs = lock_blob(stack, root, repo, name, prior)
                os.unlink(name, dir_fd=blobs)
                removed += 1
                size += prior[2]
        except OSError:
            continue
    return {"removed": removed, "bytes": size, "skipped": len(candidates) - removed}
