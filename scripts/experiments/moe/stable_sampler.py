"""Build/qualify the optional sampler against the latest upstream stable release.

No Menagerie install, model catalog, or running service is changed.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tarfile
import urllib.request
from pathlib import Path

REPO = "ggml-org/llama.cpp"
API = f"https://api.github.com/repos/{REPO}"
SOURCE = Path(__file__).with_name("native_server_readback.cpp").resolve()
CUDA_ASSET = "bin-ubuntu-cuda-12.8-x64.tar.gz"
ENGINE_FILES = (
    "llama-server",
    "libllama.so",
    "libggml-cuda.so",
    "libggml.so",
    "libggml-base.so",
    "libllama-server-impl.so",
    "libllama-common.so",
)
HOOKS = {
    "libggml-cuda.so": (
        "_Z20ggml_cuda_op_argsortR25ggml_backend_cuda_contextP11ggml_tensor",
        "_Z21ggml_cuda_op_topk_moeR25ggml_backend_cuda_contextPK11ggml_tensorPS1_S4_S3_S3_S3_RK23ggml_cuda_topk_moe_args",
    ),
    "libggml-base.so": (
        "ggml_backend_sched_alloc_graph",
        "ggml_backend_sched_graph_compute_async",
    ),
}


def get(url, *, api=False):
    headers = {"User-Agent": "Menagerie-stable-expert-sampler"}
    if api and os.environ.get("GH_TOKEN"):
        headers["Authorization"] = f"Bearer {os.environ['GH_TOKEN']}"
    return urllib.request.urlopen(
        urllib.request.Request(url, headers=headers), timeout=90
    )


def api(path):
    with get(API + path, api=True) as response:
        return json.load(response)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def download(url, path, expected=None):
    with get(url) as response, path.open("xb") as output:
        shutil.copyfileobj(response, output)
    if expected is not None and digest(path) != expected:
        raise RuntimeError(f"Upstream digest mismatch: {path.name}")


def choose_stable(latest, asset_tag, stable_sha, asset_sha):
    stable = latest.get("tag_name", "")
    if (
        latest.get("draft") is not False
        or latest.get("prerelease") is not False
        or re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", stable) is None
        or re.fullmatch(r"b[0-9]+", asset_tag) is None
        or re.fullmatch(r"[0-9a-f]{40}", stable_sha) is None
        or stable_sha != asset_sha
    ):
        raise RuntimeError(
            "The upstream asset must be linked by the stable release and match its commit."
        )
    return stable, asset_tag, stable_sha


def one_asset(release, name, *, require_digest=True):
    matches = [a for a in release["assets"] if a["name"] == name]
    if len(matches) != 1:
        raise RuntimeError(f"Expected one upstream asset named {name}")
    asset = matches[0]
    expected = (
        f"https://github.com/{REPO}/releases/download/{release['tag_name']}/{name}"
    )
    if asset["browser_download_url"] != expected:
        raise RuntimeError("Unexpected upstream download URL")
    checksum = re.fullmatch(r"sha256:([a-f0-9]{64})", asset.get("digest") or "")
    if require_digest and not checksum:
        raise RuntimeError(f"Upstream SHA256 is missing for {name}")
    return expected, checksum[1] if checksum else None


def extract(archive, output):
    output.mkdir()
    with tarfile.open(archive) as tar:
        tar.extractall(output, filter="data")


def exports(path):
    rows = subprocess.check_output(
        ["nm", "-D", "--defined-only", str(path)], text=True
    ).splitlines()
    return {row.split()[-1] for row in rows if row.split()}


def verify_hooks(engine):
    for name, symbols in HOOKS.items():
        missing = set(symbols) - exports(engine / name)
        if missing:
            raise RuntimeError(
                f"Stable CUDA ABI changed ({name}): {', '.join(sorted(missing))}"
            )


def cuda_toolkit():
    root = Path(os.environ.get("CUDA_HOME", "/usr/local/cuda"))
    if (root / "include/cuda_runtime_api.h").is_file():
        return root
    return None


def build(work):
    latest = api("/releases/latest")
    stable_tag = latest["tag_name"]
    if (
        latest.get("draft") is not False
        or latest.get("prerelease") is not False
        or re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", stable_tag) is None
    ):
        raise RuntimeError("Upstream did not return a stable llama.cpp release")
    link, _ = one_asset(latest, "nightly-tag.txt", require_digest=False)
    with get(link) as response:
        asset_tag = response.read(128).decode("ascii").strip()
    if re.fullmatch(r"b[0-9]+", asset_tag) is None:
        raise RuntimeError("Invalid binary tag in upstream stable release")
    stable_tag, asset_tag, commit = choose_stable(
        latest,
        asset_tag,
        api(f"/commits/{stable_tag}")["sha"],
        api(f"/commits/{asset_tag}")["sha"],
    )
    print(f"Qualifying stable {stable_tag} ({asset_tag}, {commit})", flush=True)
    release = api(f"/releases/tags/{asset_tag}")
    if release["tag_name"] != asset_tag:
        raise RuntimeError("Upstream returned a different binary release")
    asset, expected = one_asset(release, f"llama-{asset_tag}-{CUDA_ASSET}")
    bundle, source = work / "engine.tar.gz", work / "source.tar.gz"
    download(asset, bundle, expected)
    download(f"https://codeload.github.com/{REPO}/tar.gz/{commit}", source)
    extract(bundle, work / "engine")
    extract(source, work / "source")
    (engine,) = (work / "engine").glob("*/llama-server")
    engine = engine.parent
    (include,) = (work / "source").glob("*/ggml/include")
    verify_hooks(engine)
    sampler = work / "expert-capture.so"
    toolkit = cuda_toolkit()
    cuda_flags = (
        ["-I", str(toolkit / "include"), "-L", str(toolkit / "lib64")]
        if toolkit
        else []
    )
    subprocess.run(
        [
            "g++",
            "-std=c++20",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-shared",
            "-fPIC",
            "-I",
            str(include),
            *cuda_flags,
            str(SOURCE),
            "-o",
            str(sampler),
            "-lcudart",
            "-ldl",
        ],
        check=True,
    )
    expected_hooks = set().union(*HOOKS.values())
    if not expected_hooks <= exports(sampler):
        raise RuntimeError(
            "Compiled sampler does not provide the required hook symbols"
        )
    files = {name: digest(engine / name) for name in ENGINE_FILES}
    manifest = {
        "schema": 1,
        "stable": stable_tag,
        "engine_tag": asset_tag,
        "commit": commit,
        "archive_sha256": expected,
        "engine_files": files,
        "abi_files": {name: files[name] for name in HOOKS},
        "sampler_sha256": digest(sampler),
    }
    (work / "qualification.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Compiled sampler and verified CUDA exports for {stable_tag}", flush=True)
    return engine, sampler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="New scratch output directory")
    test = parser.add_mutually_exclusive_group()
    test.add_argument(
        "--model", type=Path, help="Run real CUDA qualification using this GGUF"
    )
    test.add_argument(
        "--fixture",
        action="store_true",
        help="Run CUDA qualification with known expert picks",
    )
    parser.add_argument(
        "--package", type=Path, help="Stage the qualified observer for the app wheel"
    )
    args = parser.parse_args()
    if args.model is not None and not args.model.is_file():
        parser.error("--model must be an existing GGUF file")
    output = args.directory.resolve()
    output.mkdir(mode=0o700)
    engine, sampler = build(output)
    package = args.package or (output / "package" if args.fixture else None)
    if package:
        package.mkdir(parents=True)
        shutil.copyfile(sampler, package / sampler.name)
        shutil.copyfile(output / "qualification.json", package / "qualification.json")

    if args.model is not None or args.fixture:
        from stable_sampler_inference import qualify

        model = (
            args.model.resolve() if args.model is not None else output / "fixture.gguf"
        )
        if args.fixture:
            import sys

            from stable_sampler_fixture import write_fixture

            (source,) = (output / "source").glob("*/gguf-py")
            sys.path.insert(0, str(source))
            write_fixture(model)
        # The integration test uses the same loader as the app. On CI the CUDA
        # runtime comes from the toolkit, rather than a managed install archive.
        if package:
            toolkit = cuda_toolkit()
            cuda_runtime = engine / "libcudart.so.12"
            if not cuda_runtime.exists() and toolkit:
                shutil.copyfile(toolkit / "lib64" / cuda_runtime.name, cuda_runtime)
        qualify(engine, sampler, model, output, fixture=args.fixture, package=package)


if __name__ == "__main__":
    main()
