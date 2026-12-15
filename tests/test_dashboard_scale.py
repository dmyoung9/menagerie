"""Run with MENAGERIE_BENCHMARK=1 and pytest -s for ASGI timings."""

import os
import statistics
import time
from contextlib import contextmanager

import httpx
import pytest

from controlplane import api


@pytest.fixture
def dashboard(tmp_path, monkeypatch):
    # Measure complete reads, not the 75 ms fallback or shared-runner speed.
    reads = api.DashboardReads
    monkeypatch.setattr(api, "DashboardReads", lambda: reads(budget=10))
    return api.create_app(tmp_path)


def populate(store, count, active):
    with store.transaction() as c:
        for i in range(count):
            ident = f"m{i:03}"
            member = dict(
                id=ident,
                name=ident,
                alias=ident,
                enabled=True,
                state="READY" if i < active else "STOPPED",
                session_id=ident,
            )
            store.put("deployment", member, c=c)
            store.put(
                "runtime_observation",
                dict(
                    id=ident,
                    session_id=ident if i != 1 else "old",
                    facts={"model": ident},
                ),
                c=c,
            )
            store.put("artifact", dict(id=ident, name=ident, format="gguf"), c=c)
            store.put(
                "template",
                dict(id=ident, artifact_id=ident, name=ident, content="x" * 32768),
                c=c,
            )
        pool = dict(
            id="pool",
            name="pool",
            member_ids=[f"m{i:03}" for i in range(count)],
            enabled=True,
        )
        store.put("deployment_set", pool, c=c)
        store.put(
            "desired",
            {
                "id": "pool",
                "rows": [
                    {"kind": "deployment_set", "data": pool},
                    {"kind": "deployment", "data": member | {"alias": "edited"}},
                ],
            },
            c=c,
        )


async def test_dashboard_queries_do_not_fan_out_per_model(dashboard, monkeypatch):
    store = dashboard.state.store
    populate(store, 32, 8)
    original = store.connect
    queries = []

    @contextmanager
    def trace():
        with original() as c:
            c.set_trace_callback(queries.append)
            yield c

    monkeypatch.setattr(store, "connect", trace)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=dashboard), base_url="http://testserver"
    ) as client:
        for endpoint in ["status", "registry/models"]:
            queries.clear()
            response = await client.get("/api/" + endpoint)
            assert response.status_code == 200
            data = response.json()
            if endpoint == "status":
                members = data["deployments"]
                assert members[0]["runtime_observation"] == {"model": "m000"}
                assert members[1]["runtime_observation"] is None
                assert members[-1]["runtime_observation"] is None
                assert members[-1]["alias"] == "edited"
                assert members[-1]["active_alias"] == "m031"
                assert data["serving_deployments"][0]["members"][-1]["changes_pending"]
            else:
                assert len(data) == 32
                for model in data:
                    [template] = model["templates"]
                    assert template["id"] == model["id"]
                    assert "content" not in template
            assert len(queries) < 16


@pytest.mark.skipif(os.getenv("MENAGERIE_BENCHMARK") != "1", reason="opt-in timing")
async def test_dashboard_read_timings(dashboard, monkeypatch):
    store = dashboard.state.store
    populate(store, 64, 16)
    original = store.connect
    connections = 0

    def connect():
        nonlocal connections
        connections += 1
        return original()

    monkeypatch.setattr(store, "connect", connect)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=dashboard), base_url="http://testserver"
    ) as client:
        for endpoint in ["/api/status", "/api/registry/models"]:
            timings = []
            counts = []
            for i in range(21):
                connections = 0
                start = time.perf_counter()
                response = await client.get(endpoint)
                elapsed = (time.perf_counter() - start) * 1000
                assert response.status_code == 200
                assert "X-Menagerie-Stale" not in response.headers
                if i:  # discard one warmup
                    timings.append(elapsed)
                    counts.append(connections)
            print(
                f"{endpoint} n=20 p50={statistics.median(timings):.2f} ms "
                f"p95={sorted(timings)[18]:.2f} ms max={max(timings):.2f} ms "
                f"connections={min(counts)}–{max(counts)}"
            )
