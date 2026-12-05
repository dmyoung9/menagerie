import asyncio
import json
import time

from test_controlplane import seed

from controlplane.api import create_app
from controlplane.live_feed import LiveFeed


def test_live_signal_is_scoped_bounded_and_cleans_up():
    feed = LiveFeed(limit=2)
    with feed.subscribe("a") as first, feed.subscribe("b") as other:
        with feed.subscribe("a") as extra:
            assert extra is None
        for _ in range(100):
            feed.notify("a")
        feed.notify("a", "activity")
        assert first.wake.is_set() and not other.wake.is_set()
        assert first.drain() == {"rate", "activity"}
        assert not first.wake.is_set()
    assert feed.count == 0
    assert not feed.subscribers


async def test_dashboard_stream_sends_fresh_scoped_snapshot_and_idle(tmp_path):
    app = create_app(tmp_path / "state")
    manager = app.state.manager
    await seed(app.state.store, tmp_path)
    messages = asyncio.Queue()
    disconnected = asyncio.Event()

    async def send(message):
        if message.get("body"):
            messages.put_nowait(message["body"])

    was_received = False

    async def receive():
        nonlocal was_received
        if not was_received:
            was_received = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def read_update():
        data = await asyncio.wait_for(messages.get(), 2)
        assert data.startswith(b"event: deployment-live\ndata: ")
        return json.loads(data.split(b"\ndata: ", 1)[1])

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/api/deployments/a/live",
        "raw_path": b"/api/deployments/a/live",
        "query_string": b"",
        "root_path": "",
        "headers": [(b"host", b"testserver")],
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 1),
    }
    task = asyncio.create_task(app(scope, receive, send))
    try:
        initial = await read_update()
        assert initial["deployment_id"] == "a"
        assert initial["throughput"]["inflight"] == 0

        manager.inflight["a"] = 1
        manager.inflight["b"] = 1
        for ident, rate in (("a", 23.0), ("b", 54.0)):
            manager.slot_throughput[ident] = {
                "ts": time.time(),
                "deployment_id": ident,
                "generation_tok_s": rate,
                "prefill_tok_s": None,
            }
            manager.live_feed.notify(ident)
        active = await read_update()
        assert active["throughput"]["current"]["generation_tok_s"] == 23.0
        assert active["throughput"]["inflight"] == 1

        manager.release(app.state.store.get("deployment", "a"))
        idle = await read_update()
        assert idle["throughput"]["inflight"] == 0
        assert idle["throughput"]["current"] is None
    finally:
        disconnected.set()
        await asyncio.wait_for(task, 3)
        assert manager.live_feed.count == 0
        await manager.close()


async def test_report_driven_update_checks_current_worker_and_skips_idle_viewers(
    tmp_path, monkeypatch
):
    import httpx

    from controlplane.expert_activity import WorkerReports

    app = create_app(tmp_path / "state")
    manager = app.state.manager
    reports = WorkerReports()
    manager.expert_reports["owner"] = reports
    started = time.time() - 0.01
    manager.inflight.update(a=1, b=1)
    manager.request_started_at.update(a=started, b=started)
    sample = {
        "captured_at": time.time(),
        "sampled_steps": 1,
        "experts_per_layer": 8,
        "top_k": 2,
        "layers": [{"layer": 3, "counts": [[2, 1], [6, 1]]}],
    }
    reports.feed("[52123] MENAGERIE_EXPERT_V1 " + json.dumps(sample))
    calls = []

    async def status(url, **_):
        calls.append(url)
        return httpx.Response(
            200,
            request=httpx.Request("GET", url),
            json={
                "data": [
                    {
                        "id": "alias-a",
                        "status": {"value": "loaded", "args": ["--port", "52123"]},
                    },
                    {
                        "id": "alias-b",
                        "status": {"value": "loaded", "args": ["--port", "52124"]},
                    },
                ]
            },
        )

    monkeypatch.setattr(manager.client, "get", status)
    wake = asyncio.Event()
    task = asyncio.create_task(
        manager._push_expert_samples(
            "owner",
            reports,
            59217,
            [("a", "alias-a", (3, 4, 8, 2)), ("b", "alias-b", (3, 4, 8, 2))],
            wake,
        )
    )
    try:
        wake.set()
        await asyncio.sleep(0.02)
        assert not calls
        with (
            manager.live_feed.subscribe("a") as a,
            manager.live_feed.subscribe("b") as b,
        ):
            wake.set()
            await asyncio.wait_for(a.wake.wait(), 1)
            assert not b.wake.is_set()
            assert calls == ["http://127.0.0.1:59217/models"]
            assert (
                manager.live_feed.latest_observation("a", None)["expert_activity"]
                == sample
            )
            assert manager.live_feed.latest_observation("b", None) is None
            # A late readiness response must not overwrite a newer view.
            manager.live_feed.observe("a", 0.0, "sleeping")
            assert (
                manager.live_feed.latest_observation("a", None)["residency"]
                == "resident"
            )
            manager.live_feed.observe("a", time.monotonic(), "sleeping")
            assert (
                manager.live_feed.latest_observation("a", None)["expert_activity"]
                is None
            )
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await manager.close()


async def test_status_exposes_scoped_live_rates_without_retaining_finished_models(
    tmp_path,
):
    import httpx

    app = create_app(tmp_path / "state")
    manager = app.state.manager
    now = time.time()
    manager.inflight.update(a=1, b=1, stale=1)
    manager.slot_throughput.update(
        a={"deployment_id": "a", "ts": now, "generation_tok_s": 42.6},
        b={"deployment_id": "b", "ts": now - 1, "prefill_tok_s": 127.3},
        stale={"deployment_id": "stale", "ts": now - 10, "generation_tok_s": 999},
    )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            payload = (await client.get("/api/status")).json()
            assert payload["current_request_throughput"]["deployment_id"] == "a"
            assert {
                s["deployment_id"]: (s.get("generation_tok_s"), s.get("prefill_tok_s"))
                for s in payload["model_request_throughput"]
            } == {"a": (42.6, None), "b": (None, 127.3)}
            manager.inflight["a"] = 0
            payload = (await client.get("/api/status")).json()
            assert [
                s["deployment_id"] for s in payload["model_request_throughput"]
            ] == ["b"]
            assert payload["current_request_throughput"]["deployment_id"] == "b"
    finally:
        await manager.close()
