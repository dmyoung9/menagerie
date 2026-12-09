import hashlib
import os

import pytest

from controlplane import model_library, storage_usage
from controlplane.store import Store

pytestmark = pytest.mark.skipif(
    not hasattr(os, "O_NOFOLLOW") or os.symlink not in os.supports_dir_fd,
    reason="managed aliases need guarded directory handles",
)
REV = "a" * 40
REPO = "example/vision"
NAME = "variants/Vision-Q4_K_M.gguf"


def example(tmp_path):
    store = Store(tmp_path / "state")
    blob = store.root / "models" / "hf" / "blobs" / "7f" / ("7f" + "8a" * 31)
    blob.parent.mkdir(parents=True)
    blob.write_bytes(b"synthetic weights")
    artifact = store.put(
        "artifact",
        {
            "id": "model",
            "name": "Vision",
            "format": "gguf",
            "source": "huggingface",
            "repo": REPO,
            "source_revision": REV,
            "local_path": str(blob),
            "sha256": hashlib.sha256(blob.read_bytes()).hexdigest(),
        },
    )
    alias = store.root / "models" / "library" / "example" / "vision" / REV / NAME
    return store, blob, artifact, alias


def test_legacy_download_gets_real_named_link_without_copy_or_registry_change(tmp_path):
    store, blob, artifact, alias = example(tmp_path)
    store.put(
        "job",
        {
            "id": "legacy",
            "repo": REPO,
            "filename": NAME,
            "state": "SUCCEEDED",
            "result": artifact,
        },
    )
    before = storage_usage.overview(store.root)["categories"]
    assert model_library.sync(store) == 1
    assert alias.is_symlink() and alias.samefile(blob) and blob.stat().st_nlink == 1
    assert storage_usage.overview(store.root)["categories"] == before
    assert store.get("artifact", "model") == artifact
    assert not model_library.sync(store)
    assert model_library.sync(store, repo="unrelated/other") == 0


def test_owned_link_tracks_removal_and_restore_but_external_and_conflicts_are_preserved(
    tmp_path,
):
    store, blob, artifact, alias = example(tmp_path)
    row = store.put(
        "downloaded_file",
        {
            "id": "file",
            "registered_artifact_id": "model",
            "name": NAME,
            "repo": REPO,
            "source_revision": REV,
            "local_path": str(blob),
            "status": "downloaded",
        },
    )
    outside = tmp_path / "user files" / "external.gguf"
    outside.parent.mkdir()
    outside.touch()
    store.put(
        "downloaded_file",
        row
        | {
            "id": "external",
            "name": "external.gguf",
            "local_path": str(outside),
        },
    )
    assert model_library.sync(store) == 1
    assert not (alias.parent.parent / "external.gguf").exists()
    contents = blob.read_bytes()
    blob.unlink()
    store.put("artifact", artifact | {"storage_missing": ["file"]})
    store.put("downloaded_file", row | {"status": "not_downloaded"})
    assert model_library.sync(store, artifact_id="model") == 1
    assert not alias.is_symlink()
    blob.write_bytes(contents)
    store.put("artifact", artifact)
    store.put("downloaded_file", row)
    assert model_library.sync(store, repo=REPO) == 1
    assert alias.samefile(blob)
    alias.unlink()
    alias.write_bytes(b"user file")
    assert model_library.sync(store) == 0
    assert alias.read_bytes() == b"user file" and outside.exists()


def test_named_library_never_walks_symlinked_parent_or_unsafe_names(tmp_path):
    store, blob, _, alias = example(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (store.root / "models" / "library").symlink_to(outside, target_is_directory=True)
    for ident, name in enumerate((NAME, "../outside.gguf", "/tmp/user.gguf")):
        store.put(
            "downloaded_file",
            {
                "id": str(ident),
                "name": name,
                "repo": REPO,
                "source_revision": REV,
                "local_path": str(blob),
                "status": "downloaded",
            },
        )
    assert model_library.sync(store) == 0
    assert not alias.exists()
    assert list(outside.iterdir()) == []
