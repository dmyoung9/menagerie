"""Select the app's optional stable llama.cpp CUDA observer, not a new engine."""

import hashlib
import json
import os
import platform
import re
from functools import lru_cache
from pathlib import Path

from . import expert_activity

ASSETS = Path(__file__).with_name("expert_sampler_assets")
ROUTER_FLAGS = {"models-preset", "models-autoload", "models-max"}
# These are the ABI inputs checked against the stock stable binary in CI.
ABI_LIBRARIES = ("libggml-cuda.so", "libggml-base.so")


@lru_cache(maxsize=256)
def _digest(path, _signature):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _matches(path, digest, directory):
    path = path.resolve(strict=True)
    if path.parent != directory or not path.is_file():
        return False
    stat = path.stat()
    return (
        _digest(
            path,
            (
                stat.st_dev,
                stat.st_ino,
                stat.st_size,
                stat.st_mtime_ns,
                stat.st_ctime_ns,
            ),
        )
        == digest
    )


def package(runtime):
    """Return an observer only for a local, trusted engine matching its ABI.

    This is not a version or launch gate: other engine builds serve normally.
    No code is downloaded, built, or selected from user-supplied paths.
    """
    if (
        runtime.get("engine") != "llama.cpp"
        or runtime.get("execution_kind") != "native"
        or not runtime.get("trust")
        or (platform.system(), platform.machine()) != ("Linux", "x86_64")
    ):
        return None
    try:
        folder = ASSETS.resolve(strict=True)
        manifest = json.loads(
            (folder / "qualification.json").read_text(encoding="utf-8")
        )
        if manifest["schema"] != 1 or set(manifest["abi_files"]) != set(ABI_LIBRARIES):
            return None
        executable = Path(runtime["executable"]).resolve(strict=True)
        if executable.name != "llama-server":
            return None
        directory = executable.parent
        # Accept the CUDA libraries only from the selected engine's directory.
        if (directory / "libcudart.so.12").resolve(strict=True).parent != directory:
            return None
        shim = folder / "expert-capture.so"
        if not _matches(shim, manifest["sampler_sha256"], folder):
            return None
        if not all(
            _matches(directory / name, manifest["abi_files"][name], directory)
            for name in ABI_LIBRARIES
        ):
            return None
        return shim, directory
    except (OSError, RuntimeError, TypeError, ValueError, KeyError):
        return None


def with_capability(runtime):
    """Expose the option on already registered engines without editing them."""
    caps = runtime.get("capabilities", {})
    flags = set(caps.get("flags", []))
    if (
        expert_activity.OPTION in flags
        or not ROUTER_FLAGS <= flags
        or package(runtime) is None
    ):
        return runtime
    return runtime | {
        "capabilities": caps
        | {
            "flags": sorted(
                flags | {expert_activity.OPTION, "menagerie-expert-lfm2moe"}
            ),
            "mechanisms": caps.get("mechanisms", {}) | {"expert_activity": True},
        }
    }


def environment(runtime, aliases, previous):
    """Arm only qualified worker aliases; leave argv and engine identity intact."""
    if not aliases or not all(
        re.fullmatch(r"[a-z0-9][a-z0-9_-]*", alias) for alias in aliases
    ):
        return {}
    allowed = ",".join(aliases)
    if expert_activity.OPTION in runtime.get("capabilities", {}).get("flags", []):
        # Keep already registered legacy wrappers working.
        return {expert_activity.ALIASES_ENV: allowed}
    if not ROUTER_FLAGS <= set(runtime.get("capabilities", {}).get("flags", [])):
        return {}
    result = package(runtime)
    if result is None:
        return {}
    shim, directory = result
    library_path = previous.get("LD_LIBRARY_PATH")
    return {
        expert_activity.ALIASES_ENV: allowed,
        "LD_PRELOAD": str(shim),
        "LD_LIBRARY_PATH": str(directory)
        + (os.pathsep + library_path if library_path else ""),
        "M43_CUDA_BACKEND": str(directory / "libggml-cuda.so"),
    }
