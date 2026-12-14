"""Validate portable deployment settings and acquire exact recipient prerequisites."""

import asyncio
import math
import re
from pathlib import Path

from . import adapters, managed_engines
from .speculation import head_matches_target

DIGEST = r"[0-9a-f]{64}"
REPO = r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}"
BUILD = r"[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}"
BACKENDS = {"cpu", "cuda", "vulkan", "metal", "rocm", "sycl"}
SPEC_MODES = {
    "none",
    "draft-mtp",
    "ngram-simple",
    "ngram-map-k",
    "ngram-map-kv",
    "ngram-mod",
}
BOUNDS = {
    "ctx-size": (0, 1048576),
    "parallel": (1, 64),
    "temp": (0, 10),
    "top-k": (0, 100000),
    "top-p": (0, 1),
    "min-p": (0, 1),
    "repeat-penalty": (0, 10),
    "presence-penalty": (-2, 2),
    "frequency-penalty": (-2, 2),
    "batch-size": (1, 262144),
    "ubatch-size": (1, 262144),
    "n-cpu-moe": (0, 4096),
    "n-cpu-ffn": (0, 4096),
    "draft-min": (0, 512),
    "draft-max": (1, 512),
}
DECIMALS = {
    "temp",
    "top-p",
    "min-p",
    "repeat-penalty",
    "presence-penalty",
    "frequency-penalty",
}
CACHE = {"f32", "f16", "bf16", "q8_0", "q4_0", "q4_1", "q5_0", "q5_1", "iq4_nl"}


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def bounded(value, minimum, maximum, *, decimal=False):
    return (
        type(value) in ((int, float) if decimal else (int,))
        and minimum <= value <= maximum
        and (type(value) is int or math.isfinite(value))
    )


def choices(value, allowed):
    return isinstance(value, str) and value in allowed


def safe_name(value):
    return (
        matches(value, r"[^/\\<>]{1,100}")
        and value.isprintable()
        and value == value.strip()
    )


def safe_file(value):
    return (
        isinstance(value, str)
        and len(value) <= 400
        and value.lower().endswith(".gguf")
        and all(
            matches(part, r"[\w.() -]+")
            and part not in {".", ".."}
            and part == part.strip()
            for part in value.split("/")
        )
    )


def keys(value, required, optional=()):
    return isinstance(value, dict) and set(required) <= value.keys() <= set(
        required
    ) | set(optional)


def portable_setting(key, value):
    if key in BOUNDS:
        return bounded(value, *BOUNDS[key], decimal=key in DECIMALS)
    if key == "gpu-layers":
        return bounded(value, -1, 4096) or choices(value, {"auto", "all"})
    if key == "cpu-moe":
        return type(value) is bool
    if key == "flash-attn":
        return type(value) is bool or choices(value, {"auto", "on", "off"})
    if key in {"cache-type-k", "cache-type-v"}:
        return choices(value, CACHE)
    if key == "spec-type":
        return choices(value, SPEC_MODES)
    return False


def validate(body):
    """Reduce validated payload to behavior-affecting data; never store sender info."""
    if not keys(body, ("name", "share")) or not isinstance(body["name"], str):
        raise ValueError("Expected the reviewed deployment and a name")
    name, share = body["name"].strip(), body["share"]
    if (
        not safe_name(name)
        or not keys(
            share,
            ("v", "kind", "name", "model", "runtime", "config", "policy", "omitted"),
            ("sender", "max_output_tokens"),
        )
        or not bounded(share["v"], 1, 3)
        or share["kind"] != "deployment"
        or not safe_name(share["name"])
        or type(share["omitted"]) is not bool
        or (
            "max_output_tokens" in share
            and (share["v"] != 3 or not bounded(share["max_output_tokens"], 1, 1048576))
        )
    ):
        raise ValueError("Invalid portable deployment")
    model, runtime, config, policy = (
        share[k] for k in ("model", "runtime", "config", "policy")
    )
    if (
        not keys(
            model,
            ("repo", "revision", "sha256"),
            ("bytes", "variant", "projector", "projector_path", "draft"),
        )
        or not matches(model["repo"], REPO)
        or not matches(model["revision"], r"[0-9a-f]{40}")
        or not matches(model["sha256"], DIGEST)
        or ("bytes" in model and not bounded(model["bytes"], 1, 2**44))
        or ("variant" in model and not safe_name(model["variant"]))
        or (
            "projector" in model
            and not (
                matches(model["projector"], r"(?i)[\w.() -]+\.gguf")
                and len(model["projector"]) <= 256
            )
        )
    ):
        raise ValueError("Invalid pinned model identity")
    if "projector_path" in model and (
        share["v"] != 3
        or "projector" in model
        or not safe_file(model["projector_path"])
    ):
        raise ValueError("Invalid pinned projector path")
    draft = model.get("draft")
    if "draft" in model and (
        not keys(draft, ("path", "sha256", "flag"))
        or not safe_file(draft["path"])
        or not matches(draft["sha256"], DIGEST)
        or not choices(draft["flag"], {"spec-draft-model", "model-draft"})
    ):
        raise ValueError("Invalid portable detached MTP identity")
    if (
        not keys(
            runtime,
            ("engine",),
            (
                "version",
                "commit",
                "sha256",
                "recipe",
                "source",
                "backend",
                "repository",
            ),
        )
        or runtime["engine"] != "llama.cpp"
        or ("version" in runtime and not matches(runtime["version"], BUILD))
        or ("commit" in runtime and not matches(runtime["commit"], r"[0-9a-f]{7,40}"))
        or ("sha256" in runtime and not matches(runtime["sha256"], DIGEST))
        or ("recipe" in runtime and not matches(runtime["recipe"], BUILD))
        or (
            "source" in runtime
            and not choices(runtime["source"], {"llama.cpp", "prism"})
        )
        or (
            "repository" in runtime
            and (
                share["v"] != 3
                or "source" in runtime
                or not matches(
                    runtime["repository"],
                    r"[a-z0-9][a-z0-9_.-]{0,95}/[a-z0-9][a-z0-9_.-]{0,95}",
                )
            )
        )
        or ("backend" in runtime and not choices(runtime["backend"], BACKENDS))
        or (
            share["v"] < 3 and (share["v"] == 2) != bool(runtime.get("source") or draft)
        )
    ):
        raise ValueError("Invalid portable engine identity")
    if (
        not isinstance(config, dict)
        or not all(portable_setting(key, value) for key, value in config.items())
        or (draft and config.get("spec-type") != "draft-mtp")
    ):
        raise ValueError("Unsupported portable deployment setting")
    if (
        not keys(
            policy, ("idle_timeout", "queue_timeout", "priority", "allow_eviction")
        )
        or not bounded(policy["idle_timeout"], 0, 86400)
        or not bounded(policy["queue_timeout"], 1, 1800)
        or not bounded(policy["priority"], 0, 100)
        or type(policy["allow_eviction"]) is not bool
    ):
        raise ValueError("Invalid portable deployment policy")
    return {
        "name": name,
        "model": {k: v for k, v in model.items() if k not in {"bytes", "variant"}},
        "runtime": runtime,
        "config": config,
        "policy": policy,
        **(
            {"catalog": {"model": {"limit": {"output": share["max_output_tokens"]}}}}
            if "max_output_tokens" in share
            else {}
        ),
    }


def _installed_repo(runtime):
    url = runtime.get("fork_url") or ""
    match = re.fullmatch(
        r"https://github\.com/([a-z0-9][a-z0-9_.-]{0,95}/[a-z0-9][a-z0-9_.-]{0,95})/?",
        url.rstrip("/").removesuffix(".git"),
        re.I,
    )
    return match[1].lower() if match else None


def _ordered_version(source, value):
    if not isinstance(value, str):
        return None
    if source == "llama.cpp":
        build = re.fullmatch(r"b([0-9]{1,9})", value)
        stable = re.fullmatch(r"v([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})", value)
        if stable:
            return "stable", tuple(map(int, stable.groups()))
    elif source == "prism":
        build = re.fullmatch(r"prism-b([0-9]{1,9})-[a-f0-9]+", value)
    else:
        stable = re.fullmatch(r"v?([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})", value)
        return ("stable", tuple(map(int, stable.groups()))) if stable else None
    return ("build", (int(build[1]),)) if build else None


def matching_engine(ref, runtime, *, order=None):
    caps = runtime.get("capabilities", {})
    managed = runtime.get("managed") or {}
    if (
        not runtime.get("trust")
        or runtime.get("engine") != "llama.cpp"
        or runtime.get("execution_kind") != "native"
        or "models-preset" not in caps.get("flags", ())
        or "gguf" not in caps.get("formats", ())
        or not (caps.get("mechanisms") or {}).get("router")
    ):
        return False
    repository = ref.get("repository")
    if repository and (managed.get("source") or repository != _installed_repo(runtime)):
        return False
    if order:
        managed_match = (
            ref.get("source")
            and ref["source"] == managed.get("source")
            and ref.get("backend")
            and ref["backend"] == managed.get("backend")
            and managed.get("recipe_id")
        )
        custom_match = repository and not ref.get("backend")
        if not (managed_match or custom_match) or not matches(
            caps.get("sha256"), DIGEST
        ):
            return False
        minimum = _ordered_version(ref.get("source"), ref.get("version"))
        installed = _ordered_version(ref.get("source"), runtime.get("version"))
        return bool(
            minimum
            and installed
            and minimum[0] == installed[0]
            and (
                installed[1] > minimum[1]
                if order == "newer"
                else installed[1] < minimum[1]
            )
        )
    if ref.get("sha256") and ref["sha256"] == caps.get("sha256"):
        return all(
            not ref.get(key) or not managed.get(key) or ref[key] == managed[key]
            for key in ("source", "backend")
        )
    if repository:
        if ref.get("commit"):
            return ref["commit"] == runtime.get("commit")
        required = _ordered_version(None, ref.get("version"))
        return required is not None and required == _ordered_version(
            None, runtime.get("version")
        )
    if ref.get("source"):
        if not (
            ref["source"] == managed.get("source")
            and ref.get("backend")
            and ref["backend"] == managed.get("backend")
            and ref.get("version")
            and ref["version"] == (runtime.get("version") or caps.get("version"))
        ):
            return False
        return not ref.get("commit") or ref["commit"] == runtime.get("commit")
    return (
        bool(ref.get("recipe"))
        and ref["recipe"] == managed.get("recipe_id")
        and (not ref.get("backend") or ref["backend"] == managed.get("backend"))
        and (
            ref["commit"] == runtime.get("commit")
            if ref.get("commit")
            else bool(ref.get("version"))
            and ref["version"] == (runtime.get("version") or caps.get("version"))
        )
    )


def file_plan(ref, manifest):
    if (
        manifest["repo"].casefold() != ref["repo"].casefold()
        or manifest["revision"] != ref["revision"]
    ):
        raise ValueError("The repository did not resolve to the exact pinned revision")
    files = {file["name"]: file for file in manifest["files"]}
    groups = manifest["groups"]
    weights = [
        g
        for g in groups
        if g["complete"]
        and g["kind"] in {"gguf_split", "standalone"}
        and g["required"]
        and g["required"][0].lower().endswith(".gguf")
        and files[g["required"][0]].get("sha256") == ref["sha256"]
    ]
    if len(weights) != 1:
        raise ValueError("Cannot identify one complete exact weight variant")
    names = list(weights[0]["required"])
    selected = [weights[0]["id"]]
    roles = {}
    for role in ("projector", "draft-head"):
        projector = role == "projector"
        link = (
            (ref.get("projector_path") or ref.get("projector"))
            if projector
            else ref.get("draft")
        )
        if not link:
            continue
        matches_groups = [
            g
            for g in groups
            if g["complete"]
            and g["kind"] == "companion"
            and len(g["required"]) == 1
            and (
                (
                    g["required"][0] == link
                    if "projector_path" in ref
                    else g["required"][0].split("/")[-1] == link
                )
                if projector
                else g["required"][0] == link["path"]
                and files[link["path"]].get("sha256") == link["sha256"]
            )
        ]
        if len(matches_groups) != 1 or matches_groups[0]["id"] in selected:
            raise ValueError(
                f"Cannot identify the exact {role} in the pinned repository"
            )
        group = matches_groups[0]
        selected.append(group["id"])
        roles[group["required"][0]] = role
        names.extend(group["required"])
    if not all(
        name in files and matches(files[name].get("sha256"), DIGEST) for name in names
    ):
        raise ValueError("A required file lacks a published SHA-256 checksum")
    return selected, [files[name] for name in names], roles


def artifact_matches(model, ref, path=None):
    if not (
        model.get("format") == "gguf"
        and (model.get("repo") or "").casefold() == ref["repo"].casefold()
        and model.get("source_revision") == ref["revision"]
        and model.get("sha256") == ref["sha256"]
        and not model.get("storage_missing")
    ):
        return False
    if path is None:
        return True
    registered = model.get("local_path")
    if not registered:
        return False
    # Hub snapshots often link to content-addressed blobs. Artifact inspection
    # stores the resolved blob, while the download record keeps the named path.
    try:
        return Path(path).samefile(registered)
    except OSError:
        return False


def verify_local(jobs, repo, revision, plan, roles):
    result = {}
    for file in plan:
        name = file["name"]
        row = jobs._get_file(repo, revision, name)
        role = roles.get(name)
        if not row or row.get("status") != "downloaded" or not row.get("local_path"):
            raise ValueError(f"Required file is not installed: {name}")
        path = Path(row["local_path"])
        if (
            not path.is_file()
            or row.get("sha256") != file["sha256"]
            or adapters.file_hash(path) != file["sha256"]
            or (role and row.get("role") != role)
        ):
            raise ValueError(f"Required file is not verified: {name}")
        result[name] = str(path)
    weights = [Path(path) for name, path in result.items() if name not in roles]
    if len({path.parent for path in weights}) != 1 or any(
        Path(result[name]).name != name.split("/")[-1]
        for name in result
        if name not in roles
    ):
        raise ValueError(
            "The installed weight shards are not together with the expected names"
        )
    return result


async def acquire(jobs, ident, share):
    """Acquire and re-check exact prerequisites without using any client paths."""
    store, ref = jobs.store, share["model"]
    jobs.import_step(ident, "Finding exact pinned model files")
    manifest = await jobs.manifest(ref["repo"], ref["revision"], verify_local=True)
    selected, files, roles = file_plan(ref, manifest)
    repo, revision = manifest["repo"], manifest["revision"]

    def find_engine():
        matches_ = [
            row
            for row in store.list("runtime")
            if matching_engine(share["runtime"], row)
        ]
        for order in ("newer", "older"):
            if matches_:
                break
            matches_ = [
                row
                for row in store.list("runtime")
                if matching_engine(share["runtime"], row, order=order)
            ]
        if len(matches_) > 1:
            raise ValueError(
                "Multiple matching engine installs; remove the ambiguity and retry"
            )
        return matches_[0] if matches_ else None

    runtime = find_engine()
    if runtime is None:
        r = share["runtime"]
        if (
            r.get("source")
            and r.get("backend")
            and any(
                (row.get("managed") or {}).get("source") == r["source"]
                and (row.get("managed") or {}).get("backend") == r["backend"]
                for row in store.list("runtime")
            )
        ):
            raise ValueError(
                "Could not verify this engine build against the shared deployment"
            )
        if r.get("repository") or not (
            (r.get("source") and r.get("version") and r.get("backend"))
            or (not r.get("source") and matches(r.get("recipe"), DIGEST))
        ):
            raise ValueError(
                "Install this engine manually, then register and trust it in Menagerie"
            )
        jobs.import_step(ident, "Installing the matching managed engine")
        recipe = await managed_engines.exact_share_recipe(
            jobs.manager.client,
            store,
            r.get("source"),
            r.get("version"),
            r.get("backend"),
            r.get("recipe"),
        )
        await managed_engines.install(jobs, ident, recipe["id"])
        runtime = find_engine()
        if runtime is None:
            raise ValueError("The installed engine did not match the shared build")

    if any(file["status"] != "downloaded" for file in files) or not any(
        artifact_matches(row, ref) for row in store.list("artifact")
    ):
        jobs.import_step(ident, "Acquiring exact model files")
        await jobs.download_files(ident, repo, revision, selected, verify_local=True)

    jobs.import_step(ident, "Verifying exact files and engine settings")
    local = await asyncio.to_thread(verify_local, jobs, repo, revision, files, roles)
    art = [
        row
        for row in store.list("artifact")
        if artifact_matches(row, ref, local[files[0]["name"]])
    ]
    if len(art) != 1:
        raise ValueError("Exact model files did not resolve to one registered variant")
    artifact = art[0]
    config = dict(share["config"])
    for name, role in roles.items():
        if role == "projector":
            config["mmproj"] = local[name]
        else:
            head = await asyncio.to_thread(adapters.gguf_metadata, local[name])
            if not head_matches_target(head, artifact.get("metadata", {})):
                raise ValueError("The MTP head does not match the target model")
            config[ref["draft"]["flag"]] = local[name]
    runtime = find_engine()
    if runtime is None:
        raise ValueError("The exact engine is no longer installed")
    executable = Path(runtime.get("executable") or "")
    digest = runtime.get("capabilities", {}).get("sha256")
    if (
        not executable.is_file()
        or not matches(digest, DIGEST)
        or await asyncio.to_thread(adapters.file_hash, executable) != digest
    ):
        raise ValueError(
            "The installed engine executable no longer matches its verified fingerprint"
        )
    schema = adapters.option_schema(runtime)
    unsupported = set(config) - schema.keys()
    if unsupported:
        raise ValueError(
            "The engine does not advertise: " + ", ".join(sorted(unsupported))
        )
    if ref.get("draft") and "draft-mtp" not in schema.get("spec-type", {}).get(
        "choices", ()
    ):
        raise ValueError("The engine does not advertise detached MTP support")
    errors = adapters.validate_profile(
        {"config": config, "raw_args": []}, artifact, runtime
    )
    if errors:
        raise ValueError("Shared settings are incompatible: " + "; ".join(errors))
    return artifact, runtime, config
