import hashlib
import io
import tarfile

import pytest

from controlplane.adapters import runtime_observation
from scripts import stable_llama


def test_direct_llama_video_fact_requires_resident_boolean():
    for value in (True, False):
        observed = runtime_observation({"modalities": {"vision": True, "video": value}})
        assert observed["capabilities"]["input_video"] is value
    for raw in (
        {"modalities": {"video": "true"}},
        {"modalities": {"video": True}, "is_sleeping": True},
        {"modalities": {"vision": True}},
    ):
        assert "input_video" not in runtime_observation(raw)["capabilities"]


def _metadata(tag, files, *, prerelease=False):
    return {
        "tag_name": tag,
        "draft": False,
        "prerelease": prerelease,
        "assets": [
            {
                "name": name,
                "browser_download_url": (
                    f"https://github.com/{stable_llama.REPO}/releases/download/{tag}/{name}"
                ),
                "digest": "sha256:" + hashlib.sha256(content).hexdigest(),
            }
            for name, content in files.items()
        ],
    }


@pytest.mark.parametrize("same_commit", [True, False])
def test_stable_pointer_is_resolved_and_checked(tmp_path, monkeypatch, same_commit):
    tag, build = "v9.8.7", "b654321"
    archive = f"llama-{build}-bin-ubuntu-x64.tar.gz"
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode="w:gz") as tar:
        item = tarfile.TarInfo("bundle/llama-server")
        item.mode = 0o755
        item.size = 4
        tar.addfile(item, io.BytesIO(b"test"))
    files = {"nightly-tag.txt": (build + "\n").encode(), archive: payload.getvalue()}
    documents = {
        "/releases/latest": _metadata(
            tag, {"nightly-tag.txt": files["nightly-tag.txt"]}
        ),
        f"/commits/{tag}": {"sha": "a" * 40},
        f"/commits/{build}": {"sha": ("a" if same_commit else "b") * 40},
        f"/releases/tags/{build}": _metadata(
            build, {archive: files[archive]}, prerelease=True
        ),
    }
    monkeypatch.setattr(stable_llama, "api", documents.__getitem__)
    monkeypatch.setattr(
        stable_llama, "request", lambda url: io.BytesIO(files[url.rsplit("/", 1)[1]])
    )
    if same_commit:
        binary, release = stable_llama.resolve_cpu(tmp_path)
        assert binary.read_bytes() == b"test"
        assert release == {"stable": tag, "binary_tag": build, "commit": "a" * 40}
    else:
        with pytest.raises(RuntimeError, match="does not match the stable commit"):
            stable_llama.resolve_cpu(tmp_path)
        assert not (tmp_path / archive).exists()
