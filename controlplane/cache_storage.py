"""Identify and reclaim unregistered files in the instance's Hugging Face cache."""

import hashlib
import os
from contextlib import ExitStack
from pathlib import Path

from . import model_storage, storage_usage
from .store import encode, identity

_EXTENSIONS = (".gguf", ".safetensors", ".mmproj", ".bin")


def entries(root):
    """Index published names by physical payload, without walking blob contents."""
    hub = root / "models" / "hf"
    if not hub.is_dir() or hub.resolve() != hub:
        return {}
    index = {}
    count = 0
    for repo in hub.iterdir():
        if not repo.name.startswith("models--") or repo.is_symlink():
            continue
        snapshots = repo / "snapshots"
        if not snapshots.is_dir() or snapshots.resolve() != snapshots:
            continue
        for directory, dirs, files in os.walk(snapshots, followlinks=False):
            count += len(dirs) + len(files)
            if count > storage_usage.MAX_ENTRIES:
                return {}  # Never use a partial ownership view for removal.
            for name in files:
                if not name.lower().endswith(_EXTENSIONS):
                    continue
                pointer = Path(directory) / name
                if not pointer.is_symlink():
                    continue
                rel = pointer.relative_to(snapshots)
                if len(rel.parts) < 2 or not model_storage._REVISION.fullmatch(
                    rel.parts[0]
                ):
                    continue
                try:
                    alias = Path(os.path.abspath(pointer.parent / pointer.readlink()))
                    if (
                        alias.parent != repo / "blobs"
                        or not model_storage._HEX.fullmatch(alias.name)
                    ):
                        continue
                    payload = pointer.resolve(strict=True)
                    payload_rel = payload.relative_to(hub).parts
                except (OSError, ValueError, RuntimeError):
                    continue
                if payload != alias and (
                    len(payload_rel) != 3
                    or payload_rel[0] != "blobs"
                    or payload_rel[1] != payload.name[:2]
                    or not model_storage._DIGEST.fullmatch(payload.name)
                ):
                    continue
                index.setdefault(("hf", *payload_rel), []).append(
                    (repo.name, alias, pointer, "/".join(rel.parts[1:]))
                )
    return index


def file_id(parts):
    return identity(["cached-model-file", parts])


def review(store, ident):
    from .storage_details import Inventory

    if not storage_usage.partial_cleanup_supported():
        raise ValueError("Safe cached-file deletion is unavailable on this platform.")
    inventory = Inventory(store)
    found = next(
        (
            (parts, links)
            for parts, links in inventory.cache_entries.items()
            if file_id(parts) == ident
        ),
        None,
    )
    if found is None:
        raise ValueError("This cached file is no longer available.")
    parts, links = found
    payload = store.root / "models" / Path(*parts)
    # Never route a registered model or companion through the cache-only action.
    if inventory.model_paths.get(parts):
        raise ValueError("This file is registered to a model. Delete it from Models.")
    for model in inventory.models.values():
        raw = model.get("local_path")
        if not raw:
            continue
        directory = Path(raw)
        if directory.is_dir() and any(
            link[2].is_relative_to(directory.resolve()) for link in links
        ):
            raise ValueError("An installed model uses this snapshot.")
    repo, alias, pointer, _ = links[0]
    if any(link[1] != alias for link in links):
        raise ValueError("This file is shared by multiple cached downloads.")
    root = alias.parent.parent
    _, target = model_storage._target(
        store,
        root,
        pointer,
        {"status": "downloaded", "local_path": str(pointer)},
        error="Could not verify the cached file.",
    )
    model_storage._snapshot_references(root, {alias}, {link[2] for link in links})
    if model_storage._external_references(
        store, None, {payload, alias}, set(), aliases={alias}
    ):
        raise ValueError("A saved model or deployment uses this file.")
    uses = model_storage._reference_predicate({payload, alias}, {alias})
    deployments = {row["id"] for row in inventory.deployments}
    if any(
        row.get("id") in deployments and uses(row)
        for unit in store.list("applied")
        for row in unit.get("rows", [])
    ):
        raise ValueError("An applied deployment uses this file.")
    for row in store.list("job"):
        if row.get("state") in {"QUEUED", "RUNNING", "STOPPING"} and (
            not row.get("repo") or "models--" + row["repo"].replace("/", "--") == repo
        ):
            raise ValueError(
                "A download is using this cache. Try again when it finishes."
            )
    measured = model_storage._shared_reclaim_estimate(
        store, root.parent, alias, target, None, set()
    )
    if target.canonical and not measured.reclaim:
        raise ValueError("Another cached download still uses this file.")
    names = sorted({link[3] for link in links})
    token = hashlib.sha256(
        encode([measured, [str(link[2]) for link in sorted(links)]]).encode()
    ).hexdigest()
    return {"token": token, "bytes": measured.reclaim, "files": names}, target


def remove(store, ident, token):
    plan, target = review(store, ident)
    if token != plan["token"]:
        raise ValueError("The cached file changed. Open Delete again.")
    with ExitStack() as stack:
        fd = storage_usage.lock_blob(
            stack,
            store.root,
            target.repo,
            target.name,
            target.identity,
            link_target=target.link,
        )
        refreshed, _ = review(store, ident)
        if refreshed["token"] != token:
            raise ValueError("The cached file changed. Open Delete again.")
        result = model_storage._remove_locked(store, [(fd, target)])
    if result["skipped"] or result["bytes"] != plan["bytes"]:
        raise ValueError("The cached file could not be fully deleted. Refresh Storage.")
    return result
