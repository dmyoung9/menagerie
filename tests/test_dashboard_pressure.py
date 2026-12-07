import asyncio
import threading
import time
from pathlib import Path

import httpx
import psutil
import pytest

from controlplane import download_worker
from controlplane.api import create_app
from controlplane.jobs import Jobs

SHA = "a" * 40


async def test_cached_reads_and_cancel_stay_responsive_during_storage_wait(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)
    store = app.state.store
    release = threading.Event()
    entered = threading.Event()
    working = asyncio.Event()
    stopped = asyncio.Event()

    async def download(_self, *_args, **_kwargs):
        working.set()
        try:
            await asyncio.sleep(10)
        finally:
            stopped.set()

    monkeypatch.setattr(Jobs, "download", download)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        headers = {
            "X-Menagerie-Token": (await client.get("/api/status")).json()["csrf_token"]
        }
        assert (await client.get("/api/registry/models")).json() == []
        started = await client.post(
            "/api/downloads",
            headers=headers,
            json={"repo": "fixture/model", "filename": "model.gguf", "revision": SHA},
        )
        ident = started.json()["id"]
        await asyncio.wait_for(working.wait(), 2)
        await client.get("/api/registry/jobs")
        original = store.list
        count = 0

        def blocked(kind, *args, **kwargs):
            nonlocal count
            if kind in {"artifact", "deployment_set", "job"}:
                if kind == "artifact":
                    count += 1
                entered.set()
                release.wait(timeout=2)
            return original(kind, *args, **kwargs)

        monkeypatch.setattr(store, "list", blocked)
        try:
            started = time.monotonic()
            replies = await asyncio.gather(
                client.get("/api/status"),
                client.get("/api/registry/jobs"),
                *(client.get("/api/registry/models") for _ in range(6)),
            )
            assert time.monotonic() - started < 0.75
            assert entered.is_set() and count == 1
            assert all(
                reply.headers.get("X-Menagerie-Stale") == "1" for reply in replies
            )
            assert replies[0].json()["host"]["stale"]
            cancelled = await asyncio.wait_for(
                client.post(f"/api/downloads/{ident}/stop", headers=headers, json={}),
                0.5,
            )
            assert cancelled.json()["state"] == "STOPPING"
            await asyncio.wait_for(stopped.wait(), 0.5)
            snapshot = await client.get("/api/registry/jobs")
            assert snapshot.json()[0]["state"] in {"STOPPING", "CANCELLED"}
        finally:
            release.set()
            async with asyncio.timeout(3):
                while store.get("job", ident)["state"] not in {"CANCELLED", "FAILED"}:
                    await asyncio.sleep(0.02)
            await app.state.manager.close()
        assert store.get("job", ident)["state"] == "CANCELLED"


def write_until_stopped(pipe, _method, options):
    marker = Path(options["filename"])
    with marker.open("wb", buffering=0) as f:
        pipe.send(("progress", {"pid": __import__("os").getpid()}))
        while True:
            f.write(b"cached bytes")
            time.sleep(0.03)


async def test_sustained_io_pressure_reaps_worker_and_keeps_partial(
    tmp_path, monkeypatch
):
    observed = []
    origin = time.monotonic()
    monkeypatch.setattr(
        download_worker,
        "_io_full_total",
        lambda: int((time.monotonic() - origin) * 500000),
    )
    partial = tmp_path / "partial"
    with pytest.raises(download_worker.StoragePressure, match="cached files are kept"):
        async with asyncio.timeout(5):
            await download_worker.run_transfer(
                "file",
                {"filename": str(partial)},
                lambda value: observed.append(value["pid"]),
                target=write_until_stopped,
            )
    assert observed and not psutil.pid_exists(observed[0])
    assert partial.stat().st_size > 0
