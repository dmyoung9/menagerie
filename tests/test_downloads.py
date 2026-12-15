import asyncio
import hashlib
import struct
from types import SimpleNamespace

import httpx
import pytest
from dashboard_client import dashboard_token

from controlplane import jobs as jobs_module
from controlplane.jobs import Jobs, selected_download
from controlplane.store import Store


def files(*names):
    return [{"name": name, "size": 100, "sha256": None} for name in names]


def test_progress_keeps_byte_facts_and_clears_them_between_phases(tmp_path):
    store = Store(tmp_path / "state")
    job = store.put("job", {"id": "download", "state": "RUNNING"})
    jobs = Jobs(SimpleNamespace(store=store))
    transfer = {"done_bytes": 512, "total_bytes": 1024, "rate_bytes_per_second": 128}
    jobs.progress(job["id"], "Downloading", transfer=transfer)
    assert store.get("job", job["id"])["transfer"] == transfer
    jobs.progress(job["id"], "Verifying checksums")
    assert store.get("job", job["id"])["transfer"] is None


def test_single_gguf_download():
    selected = selected_download(files("model-Q4_K_M.gguf"), "model-Q4_K_M.gguf")
    assert [f["name"] for f in selected] == ["model-Q4_K_M.gguf"]


def test_unknown_file_is_rejected():
    with pytest.raises(ValueError, match="not present"):
        selected_download(files("model-Q4_K_M.gguf"), "other.gguf")


def test_split_gguf_expands_to_complete_ordered_set():
    rows = files(
        "BF16/model-00002-of-00002.gguf",
        "BF16/model-00001-of-00002.gguf",
        "mmproj-F16.gguf",
    )
    selected = selected_download(rows, "BF16/model-00002-of-00002.gguf")
    assert [f["name"] for f in selected] == [
        "BF16/model-00001-of-00002.gguf",
        "BF16/model-00002-of-00002.gguf",
    ]


def test_incomplete_split_gguf_is_rejected():
    with pytest.raises(ValueError, match="found 1 of 2"):
        selected_download(
            files("BF16/model-00001-of-00002.gguf"), "BF16/model-00001-of-00002.gguf"
        )


def test_duplicate_split_shard_is_rejected():
    with pytest.raises(ValueError, match="found 2 of 2"):
        selected_download(
            files("model-00001-of-00002.gguf", "model-00001-of-00002.gguf"),
            "model-00001-of-00002.gguf",
        )


@pytest.mark.asyncio
async def test_download_persists_one_artifact_for_the_complete_shard_set(
    tmp_path, monkeypatch
):
    store = Store(tmp_path / "state")
    jobs = Jobs(SimpleNamespace(store=store))
    jobs.progress = lambda ident, text, transfer=None: None
    weights = b"GGUF" + struct.pack("<IQQ", 3, 0, 0)
    digest = hashlib.sha256(weights).hexdigest()
    names = ["BF16/model-00001-of-00002.gguf", "BF16/model-00002-of-00002.gguf"]
    metadata = {
        "files": [
            {"name": name, "size": len(weights), "sha256": digest} for name in names
        ]
    }
    downloaded = []

    async def hf_files(repo, revision):
        return metadata

    def fake_download(repo_id, filename, revision, cache_dir, tqdm_class):
        downloaded.append(filename)
        path = tmp_path / "cache" / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(weights)
        return str(path)

    jobs.hf_files = hf_files
    monkeypatch.setattr(jobs_module, "hf_hub_download", fake_download)
    revision = "a" * 40
    artifact = await jobs.download("job", "org/model-GGUF", revision, names[1])

    assert downloaded == names
    assert artifact["local_path"].endswith(names[0])
    assert artifact["name"] == "model"
    assert artifact["size_bytes"] == len(weights) * 2
    assert artifact["sha256"] == digest
    assert [s["name"] for s in artifact["metadata"]["shards"]] == names
    assert [s["path"] for s in artifact["metadata"]["shards"]] == [
        str(tmp_path / "cache" / n) for n in names
    ]


@pytest.mark.asyncio
async def test_interrupted_download_can_be_retried_without_partial_registration(
    tmp_path, monkeypatch
):
    store = Store(tmp_path / "state")
    jobs = Jobs(SimpleNamespace(store=store))
    jobs.progress = lambda ident, text, transfer=None: None
    weights = b"GGUF" + struct.pack("<IQQ", 3, 0, 0)
    names = ["model-00001-of-00002.gguf", "model-00002-of-00002.gguf"]

    async def hf_files(repo, revision):
        return {
            "files": [
                {
                    "name": n,
                    "size": len(weights),
                    "sha256": hashlib.sha256(weights).hexdigest(),
                }
                for n in names
            ]
        }

    jobs.hf_files = hf_files
    interrupted = True

    def download(repo_id, filename, revision, cache_dir, tqdm_class):
        if interrupted and filename == names[1]:
            raise OSError("Connection interrupted")
        path = tmp_path / filename
        path.write_bytes(weights)
        return str(path)

    monkeypatch.setattr(jobs_module, "hf_hub_download", download)
    with pytest.raises(OSError, match="Connection interrupted"):
        await jobs.download("first", "org/model-GGUF", "a" * 40, names[0])
    assert store.list("artifact") == []
    assert (tmp_path / names[0]).read_bytes() == weights
    interrupted = False
    artifact = await jobs.download("retry", "org/model-GGUF", "a" * 40, names[0])
    assert len(store.list("artifact")) == 1
    assert artifact["size_bytes"] == len(weights) * 2


@pytest.mark.asyncio
async def test_retry_reuses_pinned_download_payload_and_does_not_duplicate(
    tmp_path, monkeypatch
):
    from controlplane.api import create_app

    app = create_app(tmp_path)
    manager = app.state.manager
    store = app.state.store
    selection = {
        "repo": "example/vision",
        "revision": "e" * 40,
        "filename": "weights/model-Q4.gguf",
        "projector": "vision/mmproj-Q8.gguf",
    }
    calls = []

    async def download(self, ident, repo, revision, filename, projector):
        calls.append((repo, revision, filename, projector))
        if len(calls) == 1:
            raise OSError("Connection interrupted")
        return {"id": "installed-vision"}

    monkeypatch.setattr(Jobs, "download", download)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        token = await dashboard_token(client)
        headers = {"X-Menagerie-Token": token}
        response = await client.post("/api/downloads", json=selection, headers=headers)
        assert response.status_code == 200
        original = response.json()
        await asyncio.gather(*manager.tasks)
        assert store.get("job", original["id"])["state"] == "FAILED"

        path = f"/api/downloads/{original['id']}/retry"
        assert (await client.post(path, json={})).status_code == 403
        # Two browser tabs can now reach the retry while the first insert
        # awaits SQLite. They must still share the same durable job.
        retry, concurrent = await asyncio.gather(
            client.post(path, json={}, headers=headers),
            client.post(path, json={}, headers=headers),
        )
        assert retry.status_code == concurrent.status_code == 200
        assert retry.json()["id"] == concurrent.json()["id"]
        attempt = retry.json()
        assert attempt["retry_of"] == original["id"]
        assert attempt["download_selection"] == original["download_selection"]
        repeated = await client.post(path, json={}, headers=headers)
        assert repeated.json()["id"] == attempt["id"]
        await asyncio.gather(*manager.tasks)
        assert store.get("job", attempt["id"])["result"] == {"id": "installed-vision"}
        assert calls == [tuple(selection.values())] * 2

        completed_path = f"/api/downloads/{attempt['id']}/retry"
        assert (
            await client.post(completed_path, json={}, headers=headers)
        ).status_code == 409
        store.put(
            "job",
            {
                "id": "legacy",
                "operation": "download",
                "state": "FAILED",
                "repo": "example/vision",
                "filename": "weights/model-Q4.gguf",
            },
        )
        assert (
            await client.post("/api/downloads/legacy/retry", json={}, headers=headers)
        ).status_code == 409
