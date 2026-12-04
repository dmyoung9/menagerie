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
