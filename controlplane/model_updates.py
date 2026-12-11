"""Read-only comparison of an installed variant with exact upstream files."""

import re
from pathlib import Path, PurePosixPath

from huggingface_hub import HfApi

from .manifests import SPLIT_GGUF

SHA256 = re.compile(r"[a-f0-9]{64}")
GIT_OID = re.compile(r"[a-f0-9]{40}")
REPO = re.compile(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)?")
# Only names selected as branches are recorded. Never accept a URL as a ref.
BRANCH = re.compile(r"[A-Za-z0-9][A-Za-z0-9/_.-]{0,159}")
MAX_FILES = 512
SAFETENSORS_SHARD = re.compile(
    r"(?P<stem>.+)-(?P<index>\d{5})-of-(?P<total>\d{5})\.safetensors"
)


def branch(value):
    return (
        value
        if isinstance(value, str)
        and BRANCH.fullmatch(value)
        and not GIT_OID.fullmatch(value)
        and ".." not in value
        and not value.endswith(("/", ".lock"))
        and "//" not in value
        else None
    )


def _path_name(value):
    if not isinstance(value, str) or not value or len(value) > 1024:
        return None
    path = PurePosixPath(value)
    return (
        value
        if not path.is_absolute()
        and path.parts
        and path.as_posix() == value
        and ".." not in path.parts
        and "\\" not in value
        else None
    )


def _size(value):
    return value if type(value) is int and value >= 0 else None


def _manifest(repo, revision):
    """Hub metadata only: do not use the discovery API, which reads file bodies."""
    info = HfApi().model_info(repo, revision=revision, files_metadata=True, timeout=10)
    if not GIT_OID.fullmatch(info.sha or "") or info.siblings is None:
        raise ValueError("Missing revision or file list")
    files = {}
    for f in info.siblings:
        if f.rfilename in files:
            raise ValueError("Duplicate file metadata")
        files[f.rfilename] = {
            "sha256": getattr(f.lfs, "sha256", None),
            "git_oid": f.blob_id if not f.lfs else None,
            "size": _size(f.size),
        }
    return info.sha, files


def _selection(artifact, acquired, pinned, deployments):
    """Recover unchanged repository-relative identities, never guess by quant label."""
    metadata = artifact.get("metadata") or {}
    rows = {
        row["name"]: row
        for row in acquired
        if row.get("repo") == artifact["repo"]
        and row.get("source_revision") == artifact["source_revision"]
        and _path_name(row.get("name"))
    }
    selected = {}

    def add(name, digest, path):
        name = _path_name(name)
        if not name or not isinstance(digest, str) or not SHA256.fullmatch(digest):
            raise ValueError("Incomplete installed file fingerprints")
        if name in selected:
            if selected[name]["digest"] != digest:
                raise ValueError("Conflicting installed file fingerprints")
            return
        selected[name] = {"digest": digest, "path": path}

    if artifact.get("format") == "safetensors":
        digests = {
            name.replace("\\", "/"): digest
            for name, digest in (metadata.get("file_sha256") or {}).items()
        }
        registered = [
            name
            for name, row in rows.items()
            if row.get("registered_artifact_id") == artifact["id"]
        ]
        names = metadata.get("repository_files") or registered
        if not names:
            # A legacy directory inspection may have captured unrelated files
            # already cached in that snapshot. Only accept a single root
            # weights file or a complete root shard series without a bundle.
            names = list(digests)
            weights = [name for name in names if name.endswith(".safetensors")]
            if any("/" in name for name in weights):
                raise ValueError("The installed snapshot's variant is ambiguous")
            if len(weights) > 1:
                first = SAFETENSORS_SHARD.fullmatch(weights[0])
                if not first or not 2 <= int(first["total"]) <= MAX_FILES:
                    raise ValueError("The installed snapshot's variant is ambiguous")
                expected = {
                    f"{first['stem']}-{index:05d}-of-{first['total']}.safetensors"
                    for index in range(1, int(first["total"]) + 1)
                }
                if set(weights) != expected:
                    raise ValueError("The installed snapshot's variant is ambiguous")
        if not any(n.endswith(".safetensors") for n in names):
            raise ValueError("Incomplete installed snapshot inventory")
        for name in names:
            if not _path_name(name):
                raise ValueError("Invalid snapshot file identity")
            if PurePosixPath(name).name.lower().startswith("readme"):
                continue
            add(name, digests.get(name), str(Path(artifact["local_path"]) / name))
    elif artifact.get("format") == "gguf":
        shards = metadata.get("shards") or []
        if shards:
            first = SPLIT_GGUF.fullmatch(shards[0].get("name") or "")
            if first is None or not 2 <= int(first["total"]) <= MAX_FILES:
                raise ValueError("Invalid GGUF shard inventory")
            expected = {
                f"{first['stem']}-{index:05d}-of-{first['total']}.gguf"
                for index in range(1, int(first["total"]) + 1)
            }
            if (
                len(shards) != len(expected)
                or {s.get("name") for s in shards} != expected
            ):
                raise ValueError("Incomplete GGUF shard inventory")
            for shard in shards:
                add(
                    shard["name"],
                    shard.get("sha256"),
                    shard.get("path"),
                )
        else:
            name = metadata.get("repository_filename")
            if not name:
                registered = [
                    key
                    for key, row in rows.items()
                    if row.get("registered_artifact_id") == artifact["id"]
                    and key.lower().endswith(".gguf")
                    and row.get("role") not in {"projector", "draft-head"}
                ]
                if len(registered) == 1:
                    name = registered[0]
                elif not registered and artifact.get("sha256"):
                    # Older direct downloads kept a blob path, not the repo path.
                    matches = [
                        key
                        for key, f in pinned.items()
                        if key.lower().endswith(".gguf")
                        and f.get("sha256") == artifact["sha256"]
                    ]
                    if len(matches) == 1:
                        name = matches[0]
            if (
                not name
                or not name.lower().endswith(".gguf")
                or SPLIT_GGUF.fullmatch(name)
            ):
                raise ValueError("Exact installed model file is unknown")
            add(
                name,
                artifact.get("sha256"),
                artifact.get("local_path"),
            )
    else:
        raise ValueError("Unsupported model file format")

    weights = set(selected)

    # Direct-acquisition companions retain their exact repository name and digest.
    for key in ("projector", "draft_head"):
        file = metadata.get(key)
        if file:
            add(file.get("name"), file.get("sha256"), file.get("path"))

    # Files picked through repository inventory may have verified explicit
    # matches. Do not attach every downloaded projector to every quant.
    for dependency in (metadata.get("discovery") or {}).get("dependencies") or []:
        if dependency.get("status") != "header-confirmed" or not weights.intersection(
            dependency.get("matched_weights") or []
        ):
            continue
        name = dependency.get("name")
        row = rows.get(name)
        if row and row.get("status") == "downloaded":
            add(name, row.get("sha256"), row.get("local_path"))

    # Explicit deployment references can also tie a managed companion to this
    # model even if the publisher has not annotated their relationship.
    companion_flags = {
        "projector": {"mmproj"},
        "draft-head": {"spec-draft-model", "model-draft"},
    }
    for deployment in deployments:
        if deployment.get("artifact_id") != artifact["id"]:
            continue
        config = deployment.get("config") or {}
        for role, flags in companion_flags.items():
            for flag in flags:
                if not isinstance(path := config.get(flag), str) or not path:
                    continue
                compatible = [
                    row
                    for row in rows.values()
                    if row.get("role") == role
                    and row.get("status") == "downloaded"
                    and row.get("local_path") == path
                ]
                if len(compatible) == 1:
                    row = compatible[0]
                    add(row["name"], row.get("sha256"), path)

    if not selected or len(selected) > MAX_FILES:
        raise ValueError("Installed file inventory is missing or too large")
    return selected


def _comparison(before, after, digest):
    if not before:
        return "unverified"
    if before["sha256"]:
        if before["sha256"] != digest:
            return "unverified"
        old_id = ("lfs", digest)
    elif GIT_OID.fullmatch(before["git_oid"] or ""):
        # A verified pinned Git tree identifies this captured non-LFS file.
        old_id = ("git", before["git_oid"])
    else:
        return "unverified"
    if after is None:
        return "missing"
    if SHA256.fullmatch(after["sha256"] or ""):
        new_id = ("lfs", after["sha256"])
    elif GIT_OID.fullmatch(after["git_oid"] or ""):
        new_id = ("git", after["git_oid"])
    else:
        return "unverified"
    if old_id[0] != new_id[0]:
        return "unverified"
    return "unchanged" if old_id == new_id else "changed"


def _locally_reusable(local, before, size):
    """Require a present content-addressed blob of the expected size.

    Do not hash model weights while checking. Unproven copies get no estimate.
    """
    if size is None or not local["path"]:
        return False
    try:
        path = Path(local["path"]).resolve(strict=True)
        return (
            path.parent.name == "blobs"
            and path.name == (before["git_oid"] or local["digest"])
            and path.is_file()
            and path.stat().st_size == size
        )
    except (OSError, RuntimeError):
        return False


def check(artifact, acquired, *, compare_main=False, deployments=()):
    """Compute a review from saved provenance and upstream tree metadata."""
    installed = artifact.get("source_revision")
    ref = "main" if compare_main else branch(artifact.get("upstream_ref"))
    result = {
        "status": "could_not_check",
        "reason": None,
        "ref": ref,
        "installed_revision": installed,
        "upstream_revision": None,
        "files": [],
        "reuse_bytes": None,
        "download_bytes": None,
    }
    repo = artifact.get("repo")
    if (
        artifact.get("source") != "huggingface"
        or not REPO.fullmatch(repo or "")
        or any(part in {".", ".."} for part in repo.split("/"))
        or not GIT_OID.fullmatch(installed or "")
    ):
        return result | {
            "reason": "This variant has no verifiable Hugging Face revision."
        }
    if not ref:
        return result | {
            "status": "pinned",
            "reason": "No branch is tracked for this variant. The installed revision stays pinned.",
        }
    try:
        old_revision, old = _manifest(repo, installed)
        if old_revision != installed:
            raise ValueError("Pinned revision could not be verified")
        selected = _selection(artifact, acquired, old, deployments)
    except (KeyError, TypeError, ValueError, OSError, RuntimeError):
        return result | {
            "reason": "Could not verify this variant’s installed file inventory."
        }
    except Exception:
        return result | {"reason": "Hugging Face metadata is currently unavailable."}
    try:
        latest, new = _manifest(repo, ref)
    except Exception:
        return result | {"reason": "Hugging Face metadata is currently unavailable."}

    reuse, download = 0, 0
    files = []
    for name, local in sorted(selected.items()):
        before, after = old.get(name), new.get(name)
        state = _comparison(before, after, local["digest"])
        new_size = after["size"] if after is not None else None
        if state == "unchanged":
            if reuse is not None and _locally_reusable(local, before, new_size):
                reuse += new_size
            else:
                reuse = None
        elif state == "changed":
            download = (
                download + new_size
                if download is not None and new_size is not None
                else None
            )
        else:
            reuse = download = None
        files.append({"name": name, "status": state, "size_bytes": new_size})

    states = {file["status"] for file in files}
    status, reason = "up_to_date", None
    if "missing" in states:
        status = "review_required"
        reason = "An exact file is missing from the upstream revision. It may have moved or been renamed."
    elif "changed" in states:
        status = "available"
        if "unverified" in states:
            reason = "Some other files could not be compared."
    elif "unverified" in states:
        status = "could_not_check"
        reason = "Hugging Face did not provide comparable content fingerprints for every file."
    return result | {
        "status": status,
        "reason": reason,
        "upstream_revision": latest,
        "files": files,
        "reuse_bytes": reuse,
        "download_bytes": download,
    }
