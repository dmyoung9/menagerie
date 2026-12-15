"""Resolve the official Linux CPU build for the current stable llama.cpp."""

import hashlib
import json
import os
import re
import shutil
import tarfile
from urllib.request import Request, urlopen

REPO = "ggml-org/llama.cpp"
API = f"https://api.github.com/repos/{REPO}"
SEMVER = r"v[0-9]+\.[0-9]+\.[0-9]+"
BUILD_TAG = r"b[0-9]+"
SHA256 = r"[0-9a-f]{64}"
COMMIT = r"[0-9a-f]{40}"


def request(url, *, github_api=False):
    headers = {"User-Agent": "Menagerie-stable-engine-contract"}
    if github_api and (token := os.environ.get("GH_TOKEN")):
        headers["Authorization"] = f"Bearer {token}"
    return urlopen(Request(url, headers=headers), timeout=90)


def api(path):
    with request(API + path, github_api=True) as response:
        return json.load(response)


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verified_download(url, path, sha):
    with request(url) as source, path.open("xb") as output:
        shutil.copyfileobj(source, output)
    if file_digest(path) != sha:
        raise RuntimeError(f"SHA-256 mismatch: {path.name}")


def asset(release, name):
    candidates = [a for a in release["assets"] if a.get("name") == name]
    url = f"https://github.com/{REPO}/releases/download/{release['tag_name']}/{name}"
    if len(candidates) != 1 or candidates[0].get("browser_download_url") != url:
        raise RuntimeError(f"Expected one official asset named {name}")
    match = re.fullmatch("sha256:(" + SHA256 + ")", candidates[0].get("digest") or "")
    if match is None:
        raise RuntimeError(f"Missing published SHA-256: {name}")
    return url, match[1]


def resolve_cpu(work):
    """Never select by hourly build recency. A stable alias must share its commit."""
    release = api("/releases/latest")
    stable = release.get("tag_name", "")
    if (
        release.get("draft") is not False
        or release.get("prerelease") is not False
        or not re.fullmatch(SEMVER, stable)
    ):
        raise RuntimeError("Expected a published stable llama.cpp release")
    commit = api(f"/commits/{stable}").get("sha", "")
    if not re.fullmatch(COMMIT, commit):
        raise RuntimeError("Missing immutable commit for the stable release")
    binary_tag = stable
    direct_name = f"llama-{stable}-bin-ubuntu-x64.tar.gz"
    if not any(item.get("name") == direct_name for item in release["assets"]):
        link = work / "stable-build-tag.txt"
        url, sha = asset(release, "nightly-tag.txt")
        verified_download(url, link, sha)
        binary_tag = link.read_text(encoding="ascii").strip()
        if not re.fullmatch(BUILD_TAG, binary_tag):
            raise RuntimeError("Stable release supplied an invalid binary tag")
        if api(f"/commits/{binary_tag}").get("sha") != commit:
            raise RuntimeError(
                "Stable-designated build does not match the stable commit"
            )
        release = api(f"/releases/tags/{binary_tag}")
        if release.get("tag_name") != binary_tag or release.get("draft") is not False:
            raise RuntimeError("Stable-designated build release is invalid")
    name = f"llama-{binary_tag}-bin-ubuntu-x64.tar.gz"
    url, sha = asset(release, name)
    archive = work / name
    verified_download(url, archive, sha)
    destination = work / "engine"
    destination.mkdir()
    with tarfile.open(archive) as bundle:
        bundle.extractall(destination, filter="data")
    candidates = [p for p in destination.rglob("llama-server") if p.is_file()]
    if len(candidates) != 1 or not os.access(candidates[0], os.X_OK):
        raise RuntimeError("Expected exactly one executable llama-server")
    return candidates[0], {"stable": stable, "binary_tag": binary_tag, "commit": commit}
