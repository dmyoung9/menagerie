import asyncio
import hashlib
import threading
from pathlib import Path

import httpx
from dashboard_client import dashboard_token

from controlplane import adapters
from controlplane.api import create_app


def test_snapshot_fingerprints_preserve_identity_and_count_all_file_bytes(tmp_path):
    weights = tmp_path / "weights.safetensors"
    weights.write_bytes(b"weights")
    (tmp_path / "config.json").write_text("{}")
    samples = []
    result = adapters.inspect_artifact(
        tmp_path, True, lambda done, total: samples.append((done, total))
    )
    assert result == adapters.inspect_artifact(tmp_path, True)
    assert samples == [(0, 9), (2, 9), (9, 9)]
    assert (
        result["metadata"]["file_sha256"][weights.name]
        == hashlib.sha256(b"weights").hexdigest()
    )


async def test_local_import_persists_live_and_completed_job(tmp_path, monkeypatch):
    app = create_app(tmp_path / "state")
    release = threading.Event()
    snapshot = tmp_path / "snapshot"
    snapshot.mkdir()
    (snapshot / "weights.safetensors").write_bytes(b"weights")
    original = adapters.inspect_artifact

    def inspect(path, checksum, progress):
        def hold(done, total):
            progress(done, total)
            if done == 0:
                assert release.wait(5)

        return original(path, checksum, hold)

    monkeypatch.setattr(adapters, "inspect_artifact", inspect)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        token = await dashboard_token(client)
        response = await client.post(
            "/api/models/local",
            json={"path": str(snapshot)},
            headers={"X-Menagerie-Token": token},
        )
        assert response.status_code == 200
        ident = response.json()["id"]

        async def find(predicate):
            async with asyncio.timeout(3):
                while True:
                    jobs = (await client.get("/api/registry/jobs")).json()
                    current = next(j for j in jobs if j["id"] == ident)
                    if predicate(current):
                        return current
                    await asyncio.sleep(0.01)

        try:
            job = await find(lambda j: j.get("transfer"))
            assert job["operation"] == "local-model"
            assert job["progress"] == "Fingerprinting model files"
            assert job["transfer"] == {
                "done_bytes": 0,
                "total_bytes": 7,
                "rate_bytes_per_second": None,
            }
        finally:
            release.set()
        job = await find(lambda j: j["state"] == "SUCCEEDED")
        assert job["result"]["local_path"] == str(Path(snapshot).resolve())
        assert not job.get("transfer")
