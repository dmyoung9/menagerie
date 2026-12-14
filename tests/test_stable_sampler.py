"""Stable-release selection must never fall through to an unrelated nightly."""

import pytest

from scripts.experiments.moe.stable_sampler import choose_stable, one_asset

COMMIT = "a" * 40
STABLE = {"tag_name": "v1.1.1", "draft": False, "prerelease": False}


def test_accepts_upstream_binary_at_the_stable_commit():
    assert choose_stable(STABLE, "b12977", COMMIT, COMMIT) == (
        "v1.1.1",
        "b12977",
        COMMIT,
    )


@pytest.mark.parametrize(
    "release, tag, stable_sha, binary_sha",
    [
        (STABLE | {"prerelease": True}, "b12977", COMMIT, COMMIT),
        (STABLE | {"draft": True}, "b12977", COMMIT, COMMIT),
        (STABLE | {"tag_name": "b12977"}, "b12977", COMMIT, COMMIT),
        (STABLE, "b12978", COMMIT, "b" * 40),
        (STABLE, "../b12977", COMMIT, COMMIT),
    ],
)
def test_rejects_unstable_or_mismatched_assets(release, tag, stable_sha, binary_sha):
    with pytest.raises(RuntimeError, match="stable release"):
        choose_stable(release, tag, stable_sha, binary_sha)


def test_binary_asset_requires_upstream_url_and_checksum():
    name = "llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz"
    url = f"https://github.com/ggml-org/llama.cpp/releases/download/b12977/{name}"
    assets = [
        {"name": name, "browser_download_url": url, "digest": "sha256:" + "0" * 64}
    ]
    assert one_asset({"tag_name": "b12977", "assets": assets}, name) == (url, "0" * 64)
    assets[0]["digest"] = None
    with pytest.raises(RuntimeError, match="SHA256"):
        one_asset({"tag_name": "b12977", "assets": assets}, name)
