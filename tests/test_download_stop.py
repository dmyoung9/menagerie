import asyncio
import multiprocessing as mp
import os
import signal
import time
from pathlib import Path

import httpx
import psutil
import pytest

from controlplane import jobs as job_module
from controlplane.api import create_app
from controlplane.download_worker import run_transfer

SHA = "a" * 40


def transfer_fixture(pipe, method, options):
    # This runs in a real child, independently of the async job. Without stopping
    # the process, it keeps writing after its awaiting coroutine is cancelled.
    marker = Path(options["cache_dir"]) / f"{method}.partial"
    with marker.open("wb", buffering=0) as output:
        for index in range(1000):
            output.write(b"test")
            if index == 0:
                pipe.send(
                    ("progress", {"done_bytes": os.getpid(), "total_bytes": None})
                )
            time.sleep(0.025)


async def until(check, timeout=8):
    async with asyncio.timeout(timeout):
        while not (value := check()):
            await asyncio.sleep(0.02)
        return value


@pytest.mark.parametrize(
    ("filename", "method"),
    [("engine.gguf", "file"), ("__safetensors__", "snapshot")],
)
async def test_stop_reaps_only_target_worker(tmp_path, monkeypatch, filename, method):
    app = create_app(tmp_path / "state")
    store = app.state.store

    async def hf_files(_jobs, repo, revision):
        return {
            "revision": revision,
            "files": [
                {"name": "engine.gguf", "size": 4000, "sha256": None},
                {"name": "model.safetensors", "size": 4000, "sha256": None},
            ],
            "bundle_map": {"Model snapshot": ["model.safetensors"]},
        }

    pids = {}

    async def worker(kind, options, report):
        assert kind == method
        path = Path(options["cache_dir"]) / options["repo_id"].split("/")[1]
        path.mkdir(parents=True)

        def progress(data):
            pids[options["repo_id"]] = data["done_bytes"]
            report(
                {"done_bytes": 4, "total_bytes": 4000, "rate_bytes_per_second": None}
            )

        return await run_transfer(
            kind, options | {"cache_dir": str(path)}, progress, target=transfer_fixture
        )

    monkeypatch.setattr(job_module.Jobs, "hf_files", hf_files)
    monkeypatch.setattr(job_module, "run_transfer", worker)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        headers = {
            "X-Menagerie-Token": (await client.get("/api/status")).json()["csrf_token"]
        }

        async def submit(repo):
            response = await client.post(
                "/api/downloads",
                json={"repo": repo, "revision": SHA, "filename": filename},
                headers=headers,
            )
            assert response.status_code == 200
            return response.json()["id"]

        try:
            target = await submit("test/stop")
            neighbor = await submit("test/keep")
            await until(lambda: len(pids) == 2)
            stop = f"/api/downloads/{target}/stop"
            assert (await client.post(stop, json={})).status_code == 403
            reply = await client.post(stop, json={}, headers=headers)
            assert reply.json()["state"] == "STOPPING"
            await until(lambda: store.get("job", target)["state"] == "CANCELLED")
            assert not psutil.pid_exists(pids["test/stop"])
            assert psutil.pid_exists(pids["test/keep"])
            assert store.get("job", neighbor)["state"] == "RUNNING"
            assert not store.list("artifact")
            marker = tmp_path / "state/models/hf/stop" / f"{method}.partial"
            size = marker.stat().st_size
            await asyncio.sleep(0.12)
            assert marker.stat().st_size == size
            assert (await client.post(stop, json={}, headers=headers)).json()[
                "state"
            ] == "CANCELLED"
        finally:
            await app.state.manager.close()


async def test_queued_stop_never_starts_and_does_not_change_completed_jobs(tmp_path):
    app = create_app(tmp_path)
    jobs = job_module.Jobs(app.state.manager)
    effects = []

    async def action(ident):
        effects.append(ident)
        return "ok"

    queued = jobs.submit("Download queued", action, operation="download_files")
    assert jobs.stop_download(queued["id"])["state"] == "STOPPING"
    await until(lambda: jobs.store.get("job", queued["id"])["state"] == "CANCELLED")
    assert effects == []
    completed = jobs.submit("Download completed", action, operation="download")
    await until(lambda: jobs.store.get("job", completed["id"])["state"] == "SUCCEEDED")
    assert jobs.stop_download(completed["id"])["state"] == "SUCCEEDED"
    assert effects == [completed["id"]]
    other = jobs.submit("Build runtime", action)
    with pytest.raises(ValueError, match="not a model download"):
        jobs.stop_download(other["id"])
    await until(lambda: jobs.store.get("job", other["id"])["state"] == "SUCCEEDED")
    await app.state.manager.close()


async def test_stopped_file_selection_preserves_previous_verified_files(
    tmp_path, monkeypatch
):
    import hashlib

    app = create_app(tmp_path / "state")
    store = app.state.store
    first = b"model config"
    first_path = tmp_path / "config.json"
    first_path.write_bytes(first)
    second_started = asyncio.Event()

    async def hf_files(_jobs, repo, revision):
        return {
            "revision": revision,
            "files": [
                {
                    "name": "config.json",
                    "size": len(first),
                    "sha256": hashlib.sha256(first).hexdigest(),
                },
                {"name": "engine.gguf", "size": 4000, "sha256": None},
            ],
        }

    async def worker(kind, options, report):
        assert kind == "file"
        if options["filename"] == "config.json":
            return str(first_path)
        second_started.set()
        await asyncio.Future()

    monkeypatch.setattr(job_module.Jobs, "hf_files", hf_files)
    monkeypatch.setattr(job_module, "run_transfer", worker)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        headers = {
            "X-Menagerie-Token": (await client.get("/api/status")).json()["csrf_token"]
        }
        response = await client.post(
            "/api/downloads/files",
            json={
                "repo": "test/model",
                "revision": SHA,
                "selected": ["config.json", "engine.gguf"],
            },
            headers=headers,
        )
        ident = response.json()["id"]
        await asyncio.wait_for(second_started.wait(), 3)
        stop = await client.post(
            f"/api/downloads/{ident}/stop", json={}, headers=headers
        )
        assert stop.json()["state"] == "STOPPING"
        await until(lambda: store.get("job", ident)["state"] == "CANCELLED")
        files = {record["name"]: record for record in store.list("downloaded_file")}
        assert files["config.json"]["status"] == "downloaded"
        assert first_path.read_bytes() == first
        assert files["engine.gguf"]["status"] == "failed"  # eligible for explicit retry
        assert not store.list("artifact")
    await app.state.manager.close()


def slow_termination_fixture(pipe, _method, _options):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    pipe.send(("progress", {}))
    while True:
        time.sleep(0.025)


@pytest.mark.skipif(os.name != "posix", reason="Windows terminates directly")
async def test_slow_worker_termination_allows_other_loop_work(monkeypatch):
    ready = asyncio.Event()
    order = []
    spawn_process = mp.get_context("spawn").Process
    original_kill = spawn_process.kill

    def kill(process):
        order.append("reap")
        return original_kill(process)

    monkeypatch.setattr(spawn_process, "kill", kill)
    task = asyncio.create_task(
        run_transfer("file", {}, lambda _: ready.set(), target=slow_termination_fixture)
    )
    try:
        await asyncio.wait_for(ready.wait(), timeout=8)
        task.cancel()
        asyncio.get_running_loop().call_soon(order.append, "unrelated request")
        with pytest.raises(asyncio.CancelledError):
            await task
        assert order == ["unrelated request", "reap"]
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.skipif(
    not job_module.storage_usage.partial_reclaim_supported(),
    reason="protected deletion required",
)
@pytest.mark.parametrize("cancel", [True, False])
async def test_transfer_cleans_unfinished_repo_on_cancel_or_failure(
    tmp_path, monkeypatch, cancel
):
    app = create_app(tmp_path)
    jobs = job_module.Jobs(app.state.manager)
    hub = tmp_path / "models" / "hf"
    repo = "models--test--unfinished"
    locks = hub / ".locks" / repo
    locks.mkdir(parents=True)
    blobs = hub / repo / "blobs"
    blobs.mkdir(parents=True)
    partial = blobs / ("a" * 64 + ".incomplete")
    complete = blobs / ("a" * 64)
    complete.write_bytes(b"verified")
    other = hub / "models--test--other" / "blobs"
    other.mkdir(parents=True)
    other_partial = other / ("b" * 64 + ".incomplete")
    other_partial.write_bytes(b"other job")
    started = asyncio.Event()
    fail = asyncio.Event()

    async def worker(_method, _options, _report):
        partial.write_bytes(b"abandoned")
        started.set()
        await fail.wait()
        raise RuntimeError("Transfer failed")

    async def action(ident):
        return await jobs.transfer(
            ident, "file", cache_dir=str(hub), repo_id="test/unfinished"
        )

    monkeypatch.setattr(job_module, "run_transfer", worker)
    try:
        job = jobs.submit("Acquire model", action, operation="download_files")
        await asyncio.wait_for(started.wait(), 4)
        assert partial.is_file()
        if cancel:
            assert jobs.stop_download(job["id"])["state"] == "STOPPING"
        else:
            fail.set()
        expected = "CANCELLED" if cancel else "FAILED"
        await until(lambda: jobs.store.get("job", job["id"])["state"] == expected)
        assert not partial.exists()
        assert complete.read_bytes() == b"verified"
        assert other_partial.read_bytes() == b"other job"
    finally:
        await app.state.manager.close()
