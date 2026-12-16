import asyncio
import json
import os
import socket
import sqlite3
import struct
import sys
import time
from pathlib import Path

import httpx
import pytest
from dashboard_client import dashboard_token

from controlplane import adapters
from controlplane.api import capture_request_counts, create_app
from controlplane.catalog import normalize
from controlplane.manager import Conflict, Manager
from controlplane.store import Store

_used_ports: set[int] = set()


def port():
    # The OS may hand back the same ephemeral port to back-to-back bind(0)
    # calls when the pool is small or recently freed. Track issued ports so
    # deployments never share one.
    while True:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            p = s.getsockname()[1]
        if p not in _used_ports:
            _used_ports.add(p)
            return p


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path / "state")


async def seed(store, tmp_path):
    script = tmp_path / "runtime"
    source = Path(__file__).with_name("fake_runtime.py").read_text().split("\n", 1)[1]
    script.write_text(f"#!{sys.executable}\n" + source)
    script.chmod(0o700)
    runtime = {
        "id": "runtime",
        "name": "fixture",
        "engine": "llama.cpp",
        "execution_kind": "native",
        "executable": str(script),
        "env": {},
        "trust": True,
    }
    runtime["capabilities"] = await adapters.probe(runtime)
    store.put("runtime", runtime)
    weights = tmp_path / "weights.gguf"
    weights.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 0))
    store.put("artifact", adapters.inspect_artifact(weights) | {"id": "weights"})
    for ident in ("a", "b"):
        store.put(
            "deployment",
            {
                "id": ident,
                "name": ident,
                "alias": ident,
                "port": port(),
                "artifact_id": "weights",
                "runtime_id": "runtime",
                "config": {},
                "raw_args": [],
                "catalog": {},
                "profile_snapshot": {
                    "artifact_id": "weights",
                    "runtime_id": "runtime",
                    "config": {},
                    "raw_args": [],
                    "catalog": {},
                },
                "state": "STOPPED",
                "residency": "pinned",
                "priority": 50,
                "gpu": 0,
                "enabled": True,
                "reservation_mib": 2000,
                "allow_uncertain": True,
                "allow_eviction": False,
                "idle_timeout": 300,
                # Activation budget: stop-then-start can take a few seconds on
                # a busy machine (wait_for_requests + ~2s health check). A 5s
                # budget flakes under parallel load; 15s gives headroom.
                "queue_timeout": 15,
                "reservation_active": 0,
            },
        )


def baseline():
    return {
        "gpus": [
            {
                "index": 0,
                "total_mib": 16384,
                "free_mib": 14000,
                "used_mib": 2384,
                "temperature": 35,
            }
        ],
        "ram_available_mib": 32000,
        "processes": [],
        "ts": 1,
    }


def test_revision_and_backup(store):
    p = store.put("artifact", {"id": "p", "config": {"ctx": 10}})
    store.put("artifact", p | {"config": {"ctx": 20}}, expected=1)
    with pytest.raises(ValueError, match="Revision changed"):
        store.put("artifact", p, expected=1)
    assert store.history("artifact", "p")[-1]["config"]["ctx"] == 10
    assert store.backup().exists()


async def test_fresh_registry_stop_sources_snapshot_from_folded_fields(tmp_path):
    """A zero-profile registry creates deployments whose frozen snapshot is
    sourced from the deployment's own five fields; the stop transition preserves
    that snapshot rather than reaching for a (nonexistent) profile row."""
    app = create_app(tmp_path)
    store, m = app.state.store, app.state.manager
    assert store.list("profile") == []
    # A fake runtime + artifact let us exercise the real lifecycle without
    # loading a real model.
    script = tmp_path / "runtime"
    source = Path(__file__).with_name("fake_runtime.py").read_text().split("\n", 1)[1]
    script.write_text(f"#!{sys.executable}\n" + source)
    script.chmod(0o700)
    runtime = {
        "id": "runtime",
        "name": "fixture",
        "engine": "llama.cpp",
        "execution_kind": "native",
        "executable": str(script),
        "env": {},
        "trust": True,
    }
    runtime["capabilities"] = await adapters.probe(runtime)
    store.put("runtime", runtime)
    weights = tmp_path / "weights.gguf"
    weights.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 0))
    store.put("artifact", adapters.inspect_artifact(weights) | {"id": "weights"})
    m.host = baseline()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        headers = {"X-Menagerie-Token": await dashboard_token(client)}
        # Models live in a runtime pool; create the pool that owns the shared
        # runtime installation and serving port.
        pool = await client.post(
            "/api/deployment-sets",
            json={
                "name": "Folded pool",
                "engine_pool": True,
                "runtime_id": "runtime",
                "port": port(),
                "residency": "on-demand",
                "enabled": True,
                "gpu": None,
                "max_loaded": 4,
                "priority": 50,
                "idle_timeout": 300,
                "allow_eviction": False,
                "queue_timeout": 300,
                "member_ids": [],
            },
            headers=headers,
        )
        assert pool.status_code == 200, pool.text
        response = await client.post(
            "/api/model-setups",
            json={
                "name": "Folded",
                "artifact_id": "weights",
                "runtime_id": "runtime",
                "config": {"gpu-layers": 1},
                "raw_args": [],
                "catalog": {
                    "catalog_id": "folded",
                    "model": {
                        "capabilities": {
                            "tools": False,
                            "input": ["text"],
                            "output": ["text"],
                        },
                        "limit": {"output": 1024},
                    },
                },
                "alias": "folded",
                "port": port(),
                "residency": "on-demand",
                "pool_id": pool.json()["id"],
            },
            headers=headers,
        )
        assert response.status_code == 200, response.text
        d = store.get("deployment", response.json()["id"])
        # The five folded fields are stored directly on the deployment row.
        assert d["artifact_id"] == "weights"
        assert d["runtime_id"] == "runtime"
        assert d["config"] == {"gpu-layers": 1}
        assert d["raw_args"] == []
        assert "profile_id" not in d
        snap = d["profile_snapshot"]
        assert set(snap) == {
            "artifact_id",
            "runtime_id",
            "config",
            "raw_args",
            "catalog",
        }
        assert snap["artifact_id"] == d["artifact_id"]
        assert snap["runtime_id"] == d["runtime_id"]
        assert snap["config"] == d["config"]
        assert snap["raw_args"] == d["raw_args"]
        assert snap["catalog"] == d["catalog"]
        # Exercise the full lifecycle: load then unload; the frozen snapshot
        # survives the stop transition still sourced from the folded fields.
        await m.activate([d["id"]], True)
        assert store.get("deployment", d["id"])["state"] == "READY"
        await m.stop(d["id"])
        d = store.get("deployment", d["id"])
        assert d["state"] == "STOPPED"
        assert d["profile_snapshot"] == {
            "artifact_id": d["artifact_id"],
            "runtime_id": d["runtime_id"],
            "config": d["config"],
            "raw_args": d["raw_args"],
            "catalog": d["catalog"],
        }
    await m.close()


async def test_two_processes_independent_stop_and_failure_rollback(store, tmp_path):
    await seed(store, tmp_path)
    m = Manager(store)
    m.host = baseline()
    try:
        await m.activate(["a", "b"], override=True)
        assert {d["state"] for d in store.list("deployment")} == {"READY"}
        assert all("peak_gpu_mib" not in s for s in store.list("session"))
        assert all("peak_ram_mib" not in s for s in store.list("session"))
        pid_b = store.get("deployment", "b")["pid"]
        await m.stop("a")
        assert store.get("deployment", "b")["pid"] == pid_b
        assert await m.ready(store.get("deployment", "b"))
        await m.stop("b")
        d = store.get("deployment", "b")
        d["profile_snapshot"]["config"]["fail"] = True
        store.put("deployment", d)
        with pytest.raises(RuntimeError, match="exited"):
            await m.activate(["a", "b"], override=True)
        assert all(
            d["state"] == "FAILED" and not d["reservation_active"]
            for d in store.list("deployment")
        )
        assert all(not m.owned(d) for d in store.list("deployment"))
    finally:
        await m.close()


async def test_pinned_policy_and_busy_manual_stop(store, tmp_path):
    await seed(store, tmp_path)
    m = Manager(store)
    m.host = baseline()
    try:
        await m.activate(["a"], True)
        d = await m.acquire("a")
        with pytest.raises(Conflict, match="active requests"):
            await m.stop("a")
        with pytest.raises(Conflict, match="not ready"):
            await m.acquire("b")
        assert store.get("deployment", "a")["state"] == "READY"
        m.release(d)
        await m.stop("a")
    finally:
        await m.close()


async def test_capacity_port_conflict_and_stale_plan(store, tmp_path):
    await seed(store, tmp_path)
    m = Manager(store)
    m.host = baseline()
    plan = m.validate(["a"])
    d = store.get("deployment", "a")
    store.put("deployment", d | {"reservation_mib": 16000})
    assert not m.validate(["a"])["errors"]  # Legacy reservation is inert.
    with pytest.raises(Conflict, match="changed"):
        await m.activate(["a"], True, token=plan["plan_token"])
    store.put("deployment", d)
    with socket.socket() as s:
        s.bind(("127.0.0.1", d["port"]))
        assert any("occupied" in e for e in m.validate(["a"])["errors"])
    await m.close()


@pytest.mark.parametrize(
    ("usage", "timings", "expected"),
    [
        (None, {"prompt_n": 12, "cache_n": 0}, 12),
        (None, {"prompt_n": 2, "cache_n": 10}, 12),
        (None, {"prompt_n": 2}, None),
        (None, {"prompt_n": True, "cache_n": 10}, None),
        (None, {"prompt_n": 2, "cache_n": -1}, None),
        (None, {"prompt_n": 2**31 - 1, "cache_n": 1}, None),
        ({"prompt_tokens": 0}, {"prompt_n": 2, "cache_n": 10}, 0),
    ],
)
def test_capture_prompt_counts(usage, timings, expected):
    record = {"prompt_tokens": None, "output_tokens": None}
    capture_request_counts(record, usage, timings)
    assert record["prompt_tokens"] == expected


@pytest.mark.parametrize(
    ("details", "timings", "expected"),
    [
        ({"cached_tokens": 8}, {"cache_n": 10}, 8),
        ({"cached_tokens": 0}, {"cache_n": 10}, 0),
        (None, {"cache_n": 10}, 10),
        ({"cached_tokens": 13}, {}, None),
        ({"cached_tokens": True}, {}, None),
        (None, {}, None),
    ],
)
def test_capture_cached_prompt_count(details, timings, expected):
    record = {"prompt_tokens": None, "output_tokens": None}
    capture_request_counts(
        record, {"prompt_tokens": 12, "prompt_tokens_details": details}, timings
    )
    assert record["cached_prompt_tokens"] == expected
    capture_request_counts(record, None)
    assert record["cached_prompt_tokens"] == expected


async def test_gateway_streaming_nonstream_and_unknown(tmp_path):
    app = create_app(tmp_path / "api")
    store, m = app.state.store, app.state.manager
    await seed(store, tmp_path)
    m.host = baseline()
    try:
        await m.activate(["a"], True)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as c:
            denied = await c.post("/api/settings", json={})
            assert denied.status_code == 403
            bad_origin = await c.get(
                "/api/status", headers={"Origin": "http://evil.test"}
            )
            assert bad_origin.status_code == 403
            response = await c.post(
                "/v1/chat/completions",
                json={"model": "a", "messages": [], "stream": True},
            )
            assert response.status_code == 200 and "[DONE]" in response.text
            response = await c.post(
                "/v1/chat/completions", json={"model": "a", "messages": []}
            )
            assert response.json()["usage"]["completion_tokens"] == 2
            assert not m.inflight["a"]
            rows = (await c.get("/api/history/requests")).json()
            assert len(rows) == 2
            plain, stream = (r["data"] for r in rows)
            assert plain["output_tokens"] == 2
            assert plain["prompt_tokens"] == 12
            assert stream["output_tokens"] == 3
            assert stream["prompt_tokens"] == 12
            assert stream["cached_prompt_tokens"] == 10
            assert plain["cached_prompt_tokens"] is None
            assert stream["ttft"] is not None
            with store.connect() as db:
                now = time.time()
                db.executemany(
                    "INSERT INTO requests VALUES(?,?,?,?)",
                    [
                        ("sibling", now, "b", '{"generation_tok_s":99}'),
                        ("untimed", now, "a", '{"output_tokens":99,"latency":1}'),
                        (
                            "failed",
                            now,
                            "a",
                            '{"generation_tok_s":99,"error":"failed"}',
                        ),
                        ("old", now - 7200, "a", '{"generation_tok_s":99}'),
                    ],
                )
            response = await c.get("/api/deployments/a/throughput?hours=1")
            assert response.status_code == 200
            assert response.json() == [
                {"ts": rows[1]["ts"], "prefill_tok_s": 200, "generation_tok_s": 50},
                {"ts": rows[0]["ts"], "prefill_tok_s": 100, "generation_tok_s": 40},
            ]
            status = (await c.get("/api/status")).json()
            assert status["latest_request_throughput"] == {
                "ts": now,
                "deployment_id": "b",
                "prefill_tok_s": None,
                "generation_tok_s": 99,
            }
            m.inflight["a"] = 1
            m.inflight["b"] = 1
            for ident, rate in (("a", 17), ("b", 73)):
                m.slot_throughput[ident] = {
                    "deployment_id": ident,
                    "prefill_tok_s": None,
                    "generation_tok_s": rate,
                    "ts": now,
                }
                m.decode_trends.add(ident, now, rate, "slots")
            status = (await c.get("/api/status")).json()
            assert {
                row["deployment_id"]: row["trend"]
                for row in status["model_request_throughput"]
            } == {
                "a": [{"ts": now, "rate": 17, "segment": 0}],
                "b": [{"ts": now, "rate": 73, "segment": 0}],
            }
            assert status["model_request_queue"] == {}
            key = m.unit("a")["id"]
            m.apply_holds.add(key)
            pending = asyncio.create_task(m.acquire("a"))
            try:
                async with asyncio.timeout(2):
                    while not m.waiting_by_model:
                        await asyncio.sleep(0.01)
                queued = (await c.get("/api/status")).json()
                assert queued["model_request_queue"] == {"a": 1}
            finally:
                pending.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await pending
                m.apply_holds.discard(key)
            assert (await c.get("/api/status")).json()["model_request_queue"] == {}
            scoped = (await c.get("/api/deployments/a/throughput/current")).json()
            assert scoped["inflight"] == 1
            assert scoped["current"]["generation_tok_s"] == 17
            assert scoped["current"]["deployment_id"] == "a"
            assert scoped["last"]["generation_tok_s"] == 40
            assert scoped["trend"] == [{"ts": now, "rate": 17, "segment": 0}]
            m.release({"id": "a"})
            m.release({"id": "b"})
            idle = (await c.get("/api/deployments/a/throughput/current")).json()
            assert idle["inflight"] == 0 and idle["current"] is None
            assert idle["last"] == scoped["last"]
            assert idle["trend"] == scoped["trend"]
            sibling = (await c.get("/api/deployments/b/throughput")).json()
            assert sibling == [
                {"ts": now, "prefill_tok_s": None, "generation_tok_s": 99}
            ]
            response = await c.post(
                "/v1/chat/completions", json={"model": "missing", "messages": []}
            )
            assert response.status_code == 404
    finally:
        await m.close()


def test_catalog_and_supervisor_owned_flags():
    p = {"name": "demo", "config": {"ctx-size": 8192, "parallel": 2}, "catalog": {}}
    cat = normalize(p, "demo")
    assert cat["model"]["limit"]["context"] == 4096
    assert cat["model"]["cost"][0]["cache"] == {"read": 0, "write": 0}
    assert not cat["model"]["capabilities"]["tools"]
    p.update(raw_args=["--port=4444"])
    r = {
        "engine": "llama.cpp",
        "execution_kind": "native",
        "capabilities": {"formats": ["gguf"]},
    }
    assert any(
        "supervisor" in e
        for e in adapters.validate_profile(
            p, {"format": "gguf", "local_path": "a.gguf"}, r
        )
    )


async def test_concurrent_admission_does_not_reserve_estimated_memory(store, tmp_path):
    await seed(store, tmp_path)
    for ident in ("a", "b"):
        d = store.get("deployment", ident)
        store.put("deployment", d | {"reservation_mib": 8000})
    m = Manager(store)
    m.host = baseline()
    try:
        results = await asyncio.gather(
            m.activate(["a"], True), m.activate(["b"], True), return_exceptions=True
        )
        assert not any(isinstance(r, Exception) for r in results), results
        assert sum(d["state"] == "READY" for d in store.list("deployment")) == 2
    finally:
        await m.close()


async def test_failed_group_restores_authorized_previous_deployment(store, tmp_path):
    await seed(store, tmp_path)
    m = Manager(store)
    m.host = baseline()
    try:
        await m.activate(["a"], True)
        d = store.get("deployment", "b")
        d["profile_snapshot"]["config"]["fail"] = True
        store.put("deployment", d)
        with pytest.raises(
            RuntimeError, match="Fixture engine error: CUDA out of memory"
        ):
            await m.activate(["b"], True, authorized_stops=["a"])
        assert store.get("deployment", "a")["state"] == "READY"
        assert await m.ready(store.get("deployment", "a"))
        assert store.get("deployment", "b")["state"] == "FAILED"
    finally:
        await m.close()


async def test_runtime_drift_and_stale_pid_do_not_execute_or_kill(store, tmp_path):
    await seed(store, tmp_path)
    m = Manager(store)
    m.host = baseline()
    script = tmp_path / "runtime"
    script.write_text(script.read_text() + "\n# changed\n")
    with pytest.raises(Conflict, match="changed"):
        await m.activate(["a"], True)
    assert store.get("deployment", "a")["state"] == "FAILED"
    assert not m.owned({"pid": os.getpid(), "pid_started": 0})
    await m.close()


async def test_pinned_not_automatic_victim_of_on_demand(store, tmp_path):
    await seed(store, tmp_path)
    m = Manager(store)
    m.host = baseline()
    try:
        a = store.get("deployment", "a")
        store.put("deployment", a | {"reservation_mib": 9000})
        await m.activate(["a"], True)
        b = store.get("deployment", "b")
        store.put("deployment", b | {"residency": "on-demand", "reservation_mib": 9000})
        m.host["gpus"][0]["free_mib"] = 4000
        acquired = await m.acquire("b")
        m.release(acquired)
        assert store.get("deployment", "a")["state"] == "READY"
        assert await m.ready(store.get("deployment", "a"))
    finally:
        await m.close()


async def cold_status(client):
    # A cold registry read can exceed the dashboard budget before telemetry
    # is available. Retry only that documented response, never a bad payload.
    async with asyncio.timeout(3):
        while True:
            response = await client.get("/api/status")
            if response.status_code != 503:
                assert response.status_code == 200, response.text
                return response.json()
            assert response.json() == {
                "detail": "Dashboard storage is busy; retry shortly"
            }
            await asyncio.sleep(0.01)


async def test_status_reports_stale_telemetry_and_collector_errors(tmp_path):
    app = create_app(tmp_path / "api")
    m = app.state.manager
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        # Fresh sample, healthy collector -> not stale.
        m.host = baseline() | {"ts": time.time()}
        m.collector.update(
            consecutive_errors=0,
            last_error=None,
            last_error_at=None,
        )
        status = await cold_status(client)
        assert status["host"]["stale"] is False
        assert status["host"]["age_seconds"] >= 0
        assert status["collector"]["consecutive_errors"] == 0

        # A registry failure does not invalidate fresh, independent hardware data.
        m.collector.update(
            consecutive_errors=2,
            last_error="database is locked",
            last_error_at=time.time(),
        )
        status = (await client.get("/api/status")).json()
        assert status["host"]["stale"] is False
        assert status["host"]["age_seconds"] >= 0
        assert status["collector"]["consecutive_errors"] == 2

        # Old snapshot, healthy collector -> stale by age.
        m.host = baseline() | {"ts": time.time() - 3600}
        m.collector["consecutive_errors"] = 0
        m.collector["last_error"] = None
        status = (await client.get("/api/status")).json()
        assert status["host"]["stale"] is True
        assert status["host"]["age_seconds"] > 3000

        # No sample yet -> stale with a null age.
        m.host = baseline()
        del m.host["ts"]
        status = (await client.get("/api/status")).json()
        assert status["host"]["stale"] is True
        assert status["host"]["age_seconds"] is None


async def test_ui_revision_guard_and_model_catalog_contract(tmp_path):
    app = create_app(tmp_path / "api")
    store, m = app.state.store, app.state.manager
    await seed(store, tmp_path)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        status = (await client.get("/api/status")).json()
        client.headers["X-Menagerie-Token"] = status["csrf_token"]
        d = store.get("deployment", "a")
        store.put("deployment", d | {"residency": "on-demand"})
        rows = (await client.get("/v1/models")).json()["data"]
        assert len(rows) == 1 and rows[0]["menagerie"]["catalog"]["version"] == 2
        # An unloaded enabled deployment is discoverable; a disabled
        # on-demand deployment is not, even though its profile and weights exist.
        other = store.get("deployment", "b")
        store.put("deployment", other | {"residency": "on-demand", "enabled": False})
        assert [
            row["id"] for row in (await client.get("/v1/models")).json()["data"]
        ] == ["a"]
        assert rows[0]["menagerie"]["catalog"]["model"]["cost"][0]["cache"]["read"] == 0
        exported = (
            await client.post("/api/integration/opencode/export", json={})
        ).json()
        config = json.loads(Path(exported["path"]).read_text())
        assert config["providers"]["menagerie"]["models"]["a"]["modelID"] == "a"
        # The profile entity was collapsed into the deployment; the old
        # endpoints must 404 rather than accept or validate a body.
        bad = await client.post(
            "/api/profiles", json={"name": "a", "artifact_id": "weights"}
        )
        assert bad.status_code == 404
    await m.close()


async def test_on_demand_idle_unload_and_reload(store, tmp_path, monkeypatch):
    await seed(store, tmp_path)
    runtime = store.get("runtime", "runtime")
    runtime["capabilities"]["mechanisms"]["native_idle_sleep"] = False
    store.put("runtime", runtime)
    d = store.get("deployment", "a")
    store.put("deployment", d | {"residency": "on-demand", "idle_timeout": 1})
    m = Manager(store)
    m.host = baseline()
    monkeypatch.setattr(
        "controlplane.telemetry.sample_hardware", lambda: (baseline(), {})
    )
    stopped = asyncio.Event()
    original = m._stop

    async def observed_stop(*args, **kwargs):
        await original(*args, **kwargs)
        stopped.set()

    monkeypatch.setattr(m, "_stop", observed_stop)
    try:
        first = await m.acquire("a")
        assert first["state"] == "READY"
        m.release(first)
        m.last_use["a"] -= 10
        m.loop_task = asyncio.create_task(m.monitor())
        await asyncio.wait_for(stopped.wait(), 5)
        assert store.get("deployment", "a")["state"] == "STOPPED"
        second = await m.acquire("a")
        assert second["pid"] != first["pid"] and second["state"] == "READY"
        m.release(second)
    finally:
        await m.close()


async def test_pressure_evicts_only_authorized_evictable(store, tmp_path, monkeypatch):
    await seed(store, tmp_path)
    d = store.get("deployment", "a")
    store.put("deployment", d | {"residency": "evictable", "allow_eviction": True})
    m = Manager(store)
    m.host = baseline()
    pressure = baseline()
    pressure["gpus"][0]["free_mib"] = 1000
    monkeypatch.setattr(
        "controlplane.telemetry.sample_hardware", lambda: (pressure, {})
    )
    stopped = asyncio.Event()
    original = m._stop

    async def observed_stop(*args, **kwargs):
        await original(*args, **kwargs)
        stopped.set()

    monkeypatch.setattr(m, "_stop", observed_stop)
    try:
        await m.activate(["a", "b"], True)
        m.loop_task = asyncio.create_task(m.monitor())
        await asyncio.wait_for(stopped.wait(), 5)
        assert store.get("deployment", "a")["state"] == "STOPPED"
        assert store.get("deployment", "b")["state"] == "READY"
    finally:
        await m.close()


async def test_monitor_survives_a_locked_store(store, tmp_path, monkeypatch):
    await seed(store, tmp_path)
    store.put("settings", {"id": "host", "sample_seconds": 1})
    m = Manager(store)
    m.host = baseline()
    ticks = []
    induced_failures = 3

    def sample():
        ticks.append(len(ticks) + 1)
        return baseline() | {"ts": float(ticks[-1])}

    monkeypatch.setattr(
        "controlplane.telemetry.sample_hardware", lambda: (sample(), {})
    )
    listed = store.list
    recorded = store.event
    lock_failures = 0

    def flaky_list(kind, c=None):
        nonlocal lock_failures
        if kind == "deployment" and lock_failures < induced_failures:
            lock_failures += 1
            raise sqlite3.OperationalError("database is locked")
        return listed(kind, c)

    monkeypatch.setattr(store, "list", flaky_list)

    def locked_event(kind, data, deployment=None, c=None):
        if kind == "collector_error":
            raise sqlite3.OperationalError("database is locked")
        return recorded(kind, data, deployment, c)

    monkeypatch.setattr(store, "event", locked_event)
    m.loop_task = asyncio.create_task(m.monitor())
    try:
        # Phase 1: wait until the failure run has been recorded.
        for _ in range(300):
            if m.collector["consecutive_errors"]:
                break
            await asyncio.sleep(0.05)
        assert m.collector["consecutive_errors"] >= 1, "failure not recorded"
        assert m.collector["last_error"] == "database is locked"

        # Phase 2: wait until the failure run has ended (a full successful
        # iteration after the induced failures). Polling until the desired
        # state avoids relying on a specific iteration finishing first.
        for _ in range(300):
            if m.collector["consecutive_errors"] == 0 and len(ticks) > induced_failures:
                break
            await asyncio.sleep(0.05)
        assert len(ticks) > induced_failures, "collector stopped after a failed sample"
        assert not m.loop_task.done()
        # Recovery clears the in-memory error state.
        assert m.collector["consecutive_errors"] == 0
        assert m.collector["last_error"] is None
        assert m.collector["last_error_at"] is None
    finally:
        await m.close()


async def test_collector_error_is_redacted_before_exposure(tmp_path, monkeypatch):
    app = create_app(tmp_path / "api")
    m = app.state.manager
    # Fail the collector's read, not the status handler's independent read.
    store = Store(app.state.store.root)
    monkeypatch.setattr(m, "store", store)
    monkeypatch.setattr(
        "controlplane.manager.telemetry.sample_hardware", lambda: (baseline(), {})
    )
    store.put("settings", {"id": "host", "sample_seconds": 1})
    listed = store.list

    def flaky_list(kind, c=None):
        if kind == "deployment":
            raise sqlite3.OperationalError(
                "database is locked; key=hf_abc123 token=bearer xyz"
            )
        return listed(kind, c)

    monkeypatch.setattr(store, "list", flaky_list)

    def always_fail(kind, data, deployment=None, c=None):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(store, "event", always_fail)
    m.loop_task = asyncio.create_task(m.monitor())
    try:
        for _ in range(300):
            await asyncio.sleep(0.05)
            if m.collector["consecutive_errors"]:
                break
        assert m.collector["consecutive_errors"] >= 1, "no failure recorded"
        last_error = m.collector["last_error"]
        assert "database is locked" in last_error
        assert "hf_abc123" not in last_error
        assert "bearer xyz" not in last_error
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            exposed = (await cold_status(client))["collector"]["last_error"]
            assert exposed == last_error
            assert "hf_abc123" not in exposed
            assert "bearer xyz" not in exposed
    finally:
        m.store = app.state.store
        await m.close()


async def test_lifecycle_separates_deployed_serving_and_running(tmp_path):
    app = create_app(tmp_path / "api")
    store = app.state.store
    await seed(store, tmp_path)
    # b is a deployed on-demand alias; c is a retained (not deployed) record.
    b = store.get("deployment", "b")
    store.put("deployment", b | {"residency": "on-demand"})
    b = store.get("deployment", "b")
    store.put(
        "deployment", b | {"id": "c", "alias": "c", "port": port(), "enabled": False}
    )
    store.put("group", {"id": "pair", "name": "pair", "deployment_ids": ["a"]})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        client.headers["X-Menagerie-Token"] = await dashboard_token(client)
        rows = {
            d["id"]: d for d in (await client.get("/api/registry/deployments")).json()
        }
        assert rows["a"]["lifecycle"] == {
            "deployed": True,
            "serving": False,
            "runtime": "held",
            "failure": None,
            "last_stop_reason": None,
        }
        assert (
            rows["b"]["lifecycle"]["runtime"] == "idle"
            and rows["b"]["lifecycle"]["serving"]
        )
        assert (
            rows["c"]["lifecycle"]["runtime"] == "not-deployed"
            and not rows["c"]["lifecycle"]["serving"]
        )
        assert [r["id"] for r in (await client.get("/v1/models")).json()["data"]] == [
            "b"
        ]
        snapshot = rows["c"]["profile_snapshot"]
        assert (
            await client.post("/api/deployments/c/enabled", json={"enabled": True})
        ).status_code == 200
        rows = {
            d["id"]: d for d in (await client.get("/api/registry/deployments")).json()
        }
        assert rows["c"]["lifecycle"]["deployed"] and rows["c"]["lifecycle"]["serving"]
        assert rows["c"]["profile_snapshot"] == snapshot
        store.put("deployment", store.get("deployment", "a") | {"state": "READY"})
        rows = {
            d["id"]: d for d in (await client.get("/api/registry/deployments")).json()
        }
        assert (
            rows["a"]["lifecycle"]["runtime"] == "running"
            and rows["a"]["lifecycle"]["serving"]
        )
        assert (
            await client.post("/api/deployments/a/enabled", json={"enabled": False})
        ).status_code == 200
        assert store.get("deployment", "a")["state"] == "READY"
        assert not store.get("deployment", "a")["enabled"]


async def test_hardware_sampling_continues_while_runtime_poll_is_waiting(
    store, monkeypatch
):
    m = Manager(store)
    entered, release = asyncio.Event(), asyncio.Event()
    stamp = time.time()
    collected = []

    def sample():
        collected.append(stamp + len(collected))
        return baseline() | {"ts": collected[-1]}

    async def blocked_runtime_poll(_live):
        entered.set()
        await release.wait()

    store.put("settings", {"id": "host", "sample_seconds": 1})
    m.host = baseline() | {"ts": stamp - 1}
    monkeypatch.setattr(
        "controlplane.telemetry.sample_hardware", lambda: (sample(), {})
    )
    monkeypatch.setattr(m, "sample_slot_throughput", blocked_runtime_poll)
    m.loop_task = asyncio.create_task(m.monitor())
    try:
        await asyncio.wait_for(entered.wait(), 3)
        previous = m.host["ts"]
        async with asyncio.timeout(4):
            while m.host["ts"] <= previous:
                await asyncio.sleep(0.02)
        assert not release.is_set()
    finally:
        release.set()
        await m.close()


async def test_incomplete_gpu_probe_keeps_last_display_reading_not_raw_measurement(
    tmp_path,
):
    from controlplane.api import host_view

    app = create_app(tmp_path / "api")
    m = app.state.manager
    try:
        stamp = time.time()
        gpu = {"index": 0, "name": "Fixture GPU", "free_mib": 4096}
        m.publish_hardware({"ts": stamp, "gpus": [gpu], "gpu_inventory_valid": True})
        m.host["deployments"] = {"a": {"gpu_mib": 2048}}
        m.publish_hardware({"ts": stamp + 1, "gpus": [], "gpu_inventory_valid": False})
        shown = host_view(m, 2)
        assert shown["gpus"] == [gpu]
        assert shown["gpu_sample_ts"] == stamp and shown["gpu_stale"]
        assert not shown["stale"]
        assert shown["deployments"] == {"a": {"gpu_mib": 2048}}
        assert m.host["gpus"] == []
        m.publish_hardware({"ts": stamp + 2, "gpus": [], "gpu_inventory_valid": True})
        shown = host_view(m, 2)
        assert shown["gpus"] == [] and not shown["stale"]
    finally:
        await m.close()


async def test_event_stream_keeps_telemetry_flowing_while_registry_query_is_blocked(
    tmp_path, monkeypatch
):
    import threading
    from types import SimpleNamespace

    app = create_app(tmp_path / "api")
    m, store = app.state.manager, app.state.store
    m.host = baseline() | {"ts": time.time()}
    m.sample_interval = 0.05
    entered, release = threading.Event(), threading.Event()
    original = store.events

    def blocked_events(after):
        entered.set()
        if not release.wait(5):
            raise RuntimeError("test did not release registry read")
        return original(after)

    async def connected():
        return False

    monkeypatch.setattr(store, "events", blocked_events)
    route = next(
        r for r in app.routes if getattr(r, "path", None) == "/api/events/stream"
    )
    response = await route.endpoint(
        SimpleNamespace(headers={}, is_disconnected=connected), after=0
    )
    cursor = response.body_iterator
    try:
        assert (await anext(cursor)).startswith("event: telemetry")
        assert (await asyncio.wait_for(anext(cursor), 2)).startswith("event: telemetry")
        assert entered.is_set() and not release.is_set()
        m.host = m.host | {"ts": m.host["ts"] + 1}
        assert (await asyncio.wait_for(anext(cursor), 2)).startswith("event: telemetry")
    finally:
        release.set()
        await cursor.aclose()
        await m.close()


async def test_slow_gpu_process_probe_does_not_hold_up_hardware_vitals(
    store, monkeypatch
):
    import threading

    m = Manager(store)
    entered, release = threading.Event(), threading.Event()
    stamp = time.time()
    m.sample_interval = 0.05
    ticks = []

    def vitals():
        ticks.append(stamp + len(ticks))
        return baseline() | {"ts": ticks[-1]}, {"fixture-device": 0}

    def process_probe(_indices):
        entered.set()
        if not release.wait(5):
            raise RuntimeError("test did not release GPU process probe")
        return {"processes": [], "gpu_process_attribution": True}

    monkeypatch.setattr("controlplane.telemetry.sample_hardware", vitals)
    monkeypatch.setattr("controlplane.telemetry.sample_gpu_processes", process_probe)
    await m.collect_hardware()
    vitals_task = asyncio.create_task(m.sample_hardware())
    process_task = asyncio.create_task(m.sample_gpu_processes())
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        previous = m.host["ts"]
        async with asyncio.timeout(2):
            while m.host["ts"] <= previous:
                await asyncio.sleep(0.01)
        assert not release.is_set()
    finally:
        release.set()
        for task in (vitals_task, process_task):
            task.cancel()
        await asyncio.gather(vitals_task, process_task, return_exceptions=True)
        await m.close()
