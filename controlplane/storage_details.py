"""Group measured storage without exposing host paths or inferring ownership."""

from pathlib import Path

from . import cache_storage
from .store import identity

CACHE = {
    "hf": ("Download metadata", "Tracks where downloaded files are stored."),
    "huggingface": (
        "Hugging Face cache",
        "Local data used to access model repositories.",
    ),
    "nvidia": ("GPU runtime cache", "Helps the engine start faster."),
}


class Inventory:
    def __init__(self, store):
        self.store = store
        self.root = store.root
        self.detached = {}
        self.items = {}
        self.models = {row["id"]: row for row in store.list("artifact")}
        self.model_paths = {}
        self.cache_entries = cache_storage.entries(self.root)
        self.engines = {}
        self.deployments = store.list("deployment")
        self.pools = store.list("deployment_set")
        for row in store.list("downloaded_file"):
            if row.get("status") == "downloaded":
                self._map_path(
                    row.get("local_path"),
                    row.get("registered_artifact_id"),
                    row.get("name"),
                    row.get("repo"),
                    row.get("role"),
                    row["id"],
                    row.get("source_revision"),
                )
        for row in self.models.values():
            self._map_path(
                row.get("local_path"), row["id"], row.get("name"), row.get("repo")
            )
        for runtime in store.list("runtime"):
            managed = runtime.get("managed") or {}
            key = managed.get("recipe_id")
            if key and managed.get("root") == str(self.root / "engines" / key):
                self.engines.setdefault(key, []).append(runtime)

    def _map_path(
        self, path, model, name, repo, role=None, file_id=None, revision=None
    ):
        if not isinstance(path, str) or not Path(path).is_absolute():
            return
        try:
            rel = Path(path).resolve().relative_to(self.root / "models").parts
        except (ValueError, OSError, RuntimeError):
            return
        if rel and isinstance(name, str):
            self.model_paths.setdefault(rel, []).append(
                (model, name, repo, role, file_id, revision)
            )

    def _detached_weights(self, matches):
        if len(matches) != 1:
            return None
        mid, name, repo, role, fid, revision = matches[0]
        if not (mid and fid) or role in {"projector", "draft-head"}:
            return None
        if mid not in self.detached:
            history = self.store.history("artifact", mid)
            self.detached[mid] = history[0] if history else None
        row = self.detached[mid]
        if not row or row.get("source") != "huggingface":
            return None
        extension = {"gguf": ".gguf", "safetensors": ".safetensors"}.get(
            row.get("format")
        )
        if (
            extension
            and name.lower().endswith(extension)
            and row.get("repo") == repo
            and row.get("source_revision") == revision
        ):
            return row
        return None

    def _uses(self, field, ident):
        return sorted(
            {
                d.get("name") or d["id"]
                for d in self.deployments
                if (d.get("profile_snapshot") or {}).get(field) == ident
            }
        )

    def _item(self, category, kind, label, key, **details):
        ident = identity([category, kind, key])
        return self.items.setdefault(
            ident,
            {
                "id": ident,
                "category": category,
                "kind": kind,
                "label": label,
                "bytes": 0,
                "file_count": 0,
                "files": [],
                **details,
            },
        )

    def add(self, category, relative, size):
        if not size:
            return
        parts = relative[1:]
        if category in ("models", "partial_downloads"):
            repo = None
            if len(parts) > 1 and parts[0] == "hf" and parts[1].startswith("models--"):
                repo = parts[1][8:].replace("--", "/", 1)
            matches = self.model_paths.get(parts, ())
            owners = {m for m, *_ in matches if m in self.models}
            name = matches[0][1] if matches else None
            context = repo or (matches[0][2] if matches else None)
            if category == "partial_downloads":
                item = self._item(
                    "models",
                    "partial",
                    context or "Unfinished downloads",
                    context,
                    description="Unfinished files still on disk.",
                )
                name = None
            elif (
                len(matches) == 1
                and matches[0][4]
                and (
                    matches[0][3] in {"projector", "draft-head"}
                    or "mmproj" in matches[0][1].lower()
                )
            ):
                _, name, repo, role, fid, revision = matches[0]
                models = [
                    m
                    for m in self.models.values()
                    if m.get("repo") == repo
                    and m.get("source_revision") == revision
                    and m.get("source") == "huggingface"
                ]
                item = self._item(
                    "models",
                    "companion",
                    name,
                    fid,
                    file_id=fid,
                    model_id=models[0]["id"] if models else None,
                    description=(role or "projector").replace("-", " "),
                )
                name = None
            elif len(owners) == 1:
                mid = next(iter(owners))
                model = self.models[mid]
                kind = (
                    "weights" if model.get("source") == "huggingface" else "model-cache"
                )
                item = self._item(
                    "models",
                    kind,
                    model["name"],
                    mid,
                    model_id=mid,
                    description=context,
                    used_by=self._uses("artifact_id", mid),
                )
            elif not owners and (archive := self._detached_weights(matches)):
                mid = archive["id"]
                item = self._item(
                    "models",
                    "retained-weights",
                    archive["name"],
                    mid,
                    model_id=mid,
                    description="Not installed",
                )
            elif not matches and (cached := self.cache_entries.get(parts)):
                repo, _, _, name = cached[0]
                key = cache_storage.file_id(parts)
                item = self._item(
                    "models",
                    "cached-file",
                    name,
                    key,
                    file_id=key,
                    description=repo[8:].replace("--", "/", 1),
                )
                name = None
            else:
                kind = "shared" if owners else "model-cache"
                label = "Shared model files" if owners else "Other model files"
                if context:
                    label = context
                used_by = sorted({self.models[mid]["name"] for mid in owners})
                item = self._item(
                    "models",
                    kind,
                    label,
                    [context, used_by],
                    description="Shared files"
                    if owners
                    else "Companions and cached files",
                    used_by=used_by,
                )
            if name is None and category != "partial_downloads" and parts[0] != "hf":
                name = parts[-1]
        elif category == "engines":
            install = self.engines.get(parts[0], ())
            engine = install[0] if len(install) == 1 else None
            uses = self._uses("runtime_id", engine["id"]) if engine else []
            if engine:
                uses += [
                    p.get("name") or p["id"]
                    for p in self.pools
                    if p.get("runtime_id") == engine["id"]
                ]
            item = self._item(
                "engines",
                "engine",
                engine["name"] if engine else "Other engine files",
                engine["id"] if engine else None,
                runtime_id=engine["id"] if engine else None,
                description=(
                    (engine.get("managed") or {}).get("version") if engine else None
                ),
                used_by=sorted(set(uses)),
            )
            name = None
        else:
            label, description = CACHE.get(
                parts[0],
                ("Other cache", "Files Menagerie keeps to avoid repeating work."),
            )
            item = self._item("cache", "cache", label, label, description=description)
            name = None
        item["bytes"] += size
        item["file_count"] += 1
        if name and len(item["files"]) < 20 and name not in item["files"]:
            item["files"].append(name)

    def rows(self):
        # This is an inventory of measured disk bytes, not of saved models.
        # Missing-file state stays in the registry for Models and Deployments.
        return sorted(
            self.items.values(), key=lambda x: (-x["bytes"], x["label"], x["id"])
        )
