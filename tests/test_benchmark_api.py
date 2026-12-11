import json

import httpx
import pytest
from test_controlplane import port, seed

from controlplane.api import create_app
from controlplane.benchmark_api import _source_verified

BODY = {"deployment_ids": ["a", "b"], "prompt": "A private example"}
VERIFY = {
    "sha256": "0" * 64,
    "version": "version: 1.1.0-dev (build 12973, commit 59b716523)\nbuilt on test host",
}


@pytest.fixture
async def ready(tmp_path, monkeypatch):
    app = create_app(tmp_path / "state")
    manager = app.state.manager
    store = app.state.store
    await seed(store, tmp_path)
    for ident in ["a", "b"]:
        d = store.get("deployment", ident)
        store.put(
            "deployment", d | {"port": None, "state": "READY", "session_id": ident}
        )
    for ident, key in [("a", "one"), ("b", "two")]:
        store.put(
            "deployment_set",
            {
                "id": key,
                "name": key,
                "port": port(),
                "runtime_id": "runtime",
                "engine_pool": True,
                "enabled": True,
                "member_ids": [ident],
            },
        )
    runtime = store.get("runtime", "runtime")
    store.put("runtime", runtime | {"capabilities": VERIFY})
    monkeypatch.setattr(manager, "owned", lambda _: True)
    await manager.client.aclose()
    yield app, manager, store
    await manager.client.aclose()


def client(app):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    )


def _event_line(event):
    return f"data: {json.dumps(event)}\n\n"


def events(reply):
    return "".join(
        [
            _event_line(
                {
                    "choices": [{"delta": {"reasoning_content": "not visible"}}],
                    "timings": {"predicted_per_second": 999},
                }
            ),
            _event_line({"choices": [{"delta": {"content": reply}}]}),
            _event_line(
                {
                    "choices": [{"delta": {}, "finish_reason": "stop"}],
                    "timings": {"predicted_per_second": 40},
                }
            ),
            _event_line({"choices": [], "usage": {"completion_tokens": 7}}),
            "data: [DONE]\n\n",
        ]
    )


def _models(store, request, status):
    ids = next(
        u["member_ids"]
        for u in store.list("deployment_set")
        if u["port"] == request.url.port
    )
    return httpx.Response(
        200,
        json={"data": [{"id": ident, "status": {"value": status}} for ident in ids]},
    )


async def test_compare_explicit_resident_only_matches_prompt_and_keeps_history(ready):
    app, manager, store = ready
    traffic = []

    async def handler(request):
        assert request.url.host == "127.0.0.1"
        if request.method == "GET":
            assert request.url.path == "/models"
            return _models(store, request, "loaded")
        assert request.url.path == "/v1/chat/completions"
        assert dict(request.url.params) == {"autoload": "false"}
        payload = json.loads(request.content)
        traffic.append(payload)
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=events(payload["model"] + " reply"),
        )

    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    before = store.list("deployment"), store.request_totals()
    async with client(app) as c:
        token = (await c.get("/api/status")).json()["csrf_token"]
        missing_token = await c.post("/api/benchmarks/compare", json=BODY)
        assert missing_token.status_code == 403
        assert traffic == []
        response = await c.post(
            "/api/benchmarks/compare", headers={"x-menagerie-token": token}, json=BODY
        )
    assert response.status_code == 200, response.text
    assert "no-store" in response.headers["cache-control"]
    assert len(traffic) == 2
    assert [body.pop("model") for body in traffic] == ["a", "b"]
    assert traffic[0] == traffic[1]
    assert traffic[0]["cache_prompt"] is False and traffic[0]["max_tokens"] == 96
    report = response.json()
    assert report["workload_sha256"] is None and report["suite"] == "ad-hoc"
    for ident, report_row in zip("ab", report["targets"], strict=True):
        assert report_row["deployment_id"] == ident
        assert report_row["reply"] == ident + " reply"
        assert report_row["status"] == "complete"
        assert report_row["native_decode_tokens_per_s"] == 40
        assert report_row["output_tokens"] == 7
        assert report_row["first_text_ms"] >= 0
        assert report_row["quality"] is None
    assert "private example" not in response.text and "not visible" not in response.text
    assert (store.list("deployment"), store.request_totals()) == before
    assert not any(manager.inflight.values())


@pytest.mark.parametrize(
    "blocked", ["busy", "sleeping", "unknown-build", "draining", "stopped"]
)
async def test_refusal_never_sends_native_post(ready, blocked):
    app, manager, store = ready
    native = []

    async def handler(request):
        native.append(request.method)
        return _models(
            store, request, "sleeping" if blocked == "sleeping" else "loaded"
        )

    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    if blocked == "busy":
        manager.inflight["another"] = 1
    elif blocked == "unknown-build":
        runtime = store.get("runtime", "runtime")
        store.put("runtime", runtime | {"capabilities": VERIFY | {"version": "other"}})
    elif blocked == "draining":
        manager.draining["one"] = 1
    elif blocked == "stopped":
        d = store.get("deployment", "b")
        store.put("deployment", d | {"state": "STOPPED"})
    async with client(app) as c:
        token = (await c.get("/api/status")).json()["csrf_token"]
        response = await c.post(
            "/api/benchmarks/compare", headers={"x-menagerie-token": token}, json=BODY
        )
    assert response.status_code == 409, response.text
    assert "POST" not in native
    assert not native or blocked == "sleeping"


async def test_short_intervening_gateway_request_stops_comparison(ready):
    app, manager, store = ready
    native = []

    async def handler(request):
        if request.method == "GET":
            return _models(store, request, "loaded")
        native.append(request.url)
        other = await manager.acquire("b")
        manager.release(other)
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"}, text=events("unused")
        )

    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    async with client(app) as c:
        token = (await c.get("/api/status")).json()["csrf_token"]
        response = await c.post(
            "/api/benchmarks/compare", headers={"x-menagerie-token": token}, json=BODY
        )
    assert response.status_code == 409
    assert len(native) == 1
    assert not any(manager.inflight.values())


async def test_presets_do_not_return_model_replies(ready):
    app, manager, store = ready

    async def handler(request):
        if request.method == "GET":
            return _models(store, request, "loaded")
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=events("private reply"),
        )

    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    async with client(app) as c:
        token = (await c.get("/api/status")).json()["csrf_token"]
        response = await c.post(
            "/api/benchmarks/compare",
            headers={"x-menagerie-token": token},
            json={"deployment_ids": ["a", "b"], "suite": "quality"},
        )
    assert response.status_code == 200
    report = response.json()
    assert report["suite"] == "quality" and len(report["workload_sha256"]) == 64
    assert all(
        t["quality"] == {"correct": 0, "scored": 3, "attempted": 3}
        for t in report["targets"]
    )
    assert "private reply" not in response.text


async def test_dashboard_preview_and_lan_never_probe_or_start(ready):
    app, manager, _ = ready

    def handler(request):
        pytest.fail("Benchmark preview or LAN initiated an engine request")

    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    async with client(app) as c:
        token = (await c.get("/api/status")).json()["csrf_token"]
        response = await c.get("/api/benchmarks/compare")
        assert response.status_code in (404, 405)
        invalid = await c.post(
            "/api/benchmarks/compare",
            headers={"x-menagerie-token": token},
            json={**BODY, "suite": "quality"},
        )
        assert invalid.status_code == 422
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("192.0.2.8", 16782)),
        base_url="http://testserver",
    ) as lan:
        response = await lan.post(
            "/api/benchmarks/compare", headers={"x-menagerie-token": token}, json=BODY
        )
        assert response.status_code == 403


@pytest.mark.parametrize(
    ("version", "allowed"),
    [
        ("version: 12973 (59b716523)", True),
        ("version: 1.1.0-dev (build 12973, commit 59b716523)", True),
        ("version: 0.7.0-dev (build 12128, commit d7b289683)", True),
        ("version: 1.1.0-dev (build 12973, commit abcdef123)", False),
        ("version: 1.1.0-dev (build 12974, commit 59b716523)", False),
    ],
)
def test_source_gating_uses_verified_build_and_commit(version, allowed):
    assert (
        _source_verified(
            {
                "engine": "llama.cpp",
                "execution_kind": "native",
                "capabilities": VERIFY | {"version": version},
            }
        )
        is allowed
    )
