"""Create a separate, version-locked experimental runtime; never install it."""

import argparse
import hashlib
import json
import platform
import subprocess
from pathlib import Path

# The CUDA x86_64 distribution used for the compatibility and parity checks.
PINNED = {
    "llama-server": "a7906f383a2bb4bb24a7a6f54d202d76cc073f412af306404badb6b5e4a82ea8",
    "libllama.so": "2d3e0d78a7f8be26e535624d8c00a154d000b2683826079a81ac9b7ac73d21c0",
    "libggml-cuda.so": "2e97d4df0e344cf32fa972da4ba38ba484396d2487843141c1f975c0a05cfa6a",
    "libggml.so": "9793733fafb658222f073e551128f2f5b5862070f063fcb401f4c2e5421cf108",
    "libggml-base.so": "081515b52e883623e6ddf7e0ea24c11b40b9f99b84679a95f261e5177cdc5a13",
    "libllama-server-impl.so": "c7e9743defc73be662ff6a5d641f75b2b29e6a21d9035d54fdd17c47c5cd4943",
    "libllama-common.so": "389af516eb5b4f7f7f96e835353ae89569e4c95260f5c9663793470be9029777",
}
LAUNCHER = '''#!/usr/bin/python3
"""Launch the separately opted-in b12973 expert sampling runtime."""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys

engine = Path({engine!r})
shim = Path(__file__).resolve().with_name("expert-capture.so")
exe = engine / "llama-server"
pins = {pins}
args = sys.argv[1:]
aliases = os.environ.get("MENAGERIE_EXPERT_ALIASES", "")
if aliases and not re.fullmatch(r"[a-z0-9][a-z0-9_-]*(?:,[a-z0-9][a-z0-9_-]*)*", aliases):
    sys.exit("Invalid expert activity deployment aliases")
env = {{k: v for k, v in os.environ.items()
       if k not in ("LD_PRELOAD", "LD_LIBRARY_PATH") and not k.startswith("M43_")}}

def verify(path, expected):
    with path.open("rb") as handle:
        actual = hashlib.file_digest(handle, "sha256").hexdigest()
    if actual != expected:
        sys.exit("Expert runtime is out of date or was modified: " + path.name)

for name, digest in pins.items():
    verify(engine / name, digest)
verify(shim, {shim!r})

if args == ["--help"]:
    code = subprocess.call([exe, *args], env=env)
    if not code:
        print("--menagerie-expert-activity  Menagerie per-model capture (Linux CUDA b12973)")
        for flag in {qualified}:
            print("--" + flag + "  Verified expert capture layout")
    raise SystemExit(code)
if aliases and "--models-preset" in args:
    env["M43_CUDA_BACKEND"] = str(engine / "libggml-cuda.so")
    env["LD_PRELOAD"] = str(shim)
else:
    env.pop("MENAGERIE_EXPERT_ALIASES", None)
os.execve(exe, [exe, *args], env)
'''


def file_hash(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", type=Path, required=True)
    parser.add_argument(
        "--headers", type=Path, required=True, help="ggml/include from llama.cpp b12973"
    )
    parser.add_argument(
        "--qualified-model",
        choices=("lfm2moe", "gpt-oss"),
        action="append",
        default=[],
        help="Advertise an additional layout only after target-GPU parity and capture checks.",
    )
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Linux", "x86_64"):
        parser.error("experimental capture requires Linux x86_64")
    engine, headers = args.engine.resolve(), args.headers.resolve()
    for name, expected in PINNED.items():
        if file_hash(engine / name) != expected:
            parser.error(f"mismatched b12973 runtime: {name}")
    args.output.mkdir(mode=0o700)
    shim = args.output / "expert-capture.so"
    subprocess.run(
        [
            "g++",
            "-std=c++20",
            "-O2",
            "-Wall",
            "-Wextra",
            "-shared",
            "-fPIC",
            "-I",
            headers,
            Path(__file__).with_name("native_server_readback.cpp"),
            "-o",
            shim,
            "-lcudart",
            "-ldl",
        ],
        check=True,
    )
    launcher = args.output / "llama-server-expert"
    launcher.write_text(
        LAUNCHER.format(
            engine=str(engine),
            pins=json.dumps(PINNED),
            shim=file_hash(shim),
            qualified=json.dumps(
                sorted({"menagerie-expert-" + name for name in args.qualified_model})
            ),
        ),
        encoding="utf-8",
    )
    launcher.chmod(0o700)


if __name__ == "__main__":
    main()
