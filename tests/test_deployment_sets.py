import asyncio
import time

import httpx
import pytest
from test_controlplane import baseline, port, seed

from controlplane import deployment_sets
from controlplane.api import create_app
from controlplane.manager import Conflict, Manager
from controlplane.schema import Deployment


def link(store, ids=("a", "b"), **policy):
    value = {
        "id": "pair",
        "name": "Pair",
        "member_ids": list(ids),
        "residency": "on-demand",
        "priority": 50,
        "idle_timeout": 1,
        "allow_eviction": True,
        "enabled": True,
        "queue_timeout": 5,
    } | policy
    with store.transaction() as c:
        saved = store.put("deployment_set", value, c=c)
        for ident in ids:
            d = store.get("deployment", ident, c)
            store.put(
                "deployment",
                d | {k: value[k] for k in deployment_sets.POLICY_KEYS},
                c=c,
            )
    return saved


async def setup(tmp_path):
    app = create_app(tmp_path / "state")
    await seed(app.state.store, tmp_path)
    app.state.manager.host = baseline()
    return app, app.state.store, app.state.manager


def third(store):
    d = store.get("deployment", "a")
    store.put(
        "deployment",
        d
        | {
            "id": "c",
            "name": "Large",
            "alias": "c",
            "port": port(),
            "artifact_id": d["artifact_id"],
            "runtime_id": d["runtime_id"],
            "config": d["config"],
            "raw_args": d["raw_args"],
            "catalog": {},
            "profile_snapshot": d["profile_snapshot"] | {"catalog": {}},
            "residency": "on-demand",
            "allow_eviction": True,
        },
    )


def observed_capacity(manager):
    """Switch scenarios use measured history/processes, not invented reservations."""
    # Auto-device deployments (gpu=None) still run on a real GPU; attribute
    # their measured MiB to the first GPU in this fixture instead of a
    # literal "None" key that would break int() in the stop planner.
    default_device = str(manager.host["gpus"][0]["index"])
    for d in manager.store.list("deployment"):
        manager.store.put(
            "session",
            {
                "id": "observed-" + d["id"],
                "profile_hash": manager.estimate(d)["profile_hash"],
                "started_at": time.time(),
                "outcome": "stopped",
                "peak_gpu_mib": 2000,
            },
        )
        manager.host.setdefault("deployments", {})[d["id"]] = {
            "gpu_mib": 6000,
            "gpu_by_device_mib": {
                str(d["gpu"] if d["gpu"] is not None else default_device): 6000
            },
        }


async def test_either_alias_loads_whole_unit_and_member_stop_stops_all(tmp_path):
    _, store, m = await setup(tmp_path)
    link(store)
    try:
        a, b = await asyncio.gather(m.acquire("a"), m.acquire("b"))
        assert all(d["state"] == "READY" for d in store.list("deployment"))
        assert len(store.list("session")) == 2
        m.release(a)
        m.release(b)
        await m.stop("a")
        assert all(d["state"] == "STOPPED" for d in store.list("deployment"))
    finally:
        await m.close()


async def test_shared_idle_timer_waits_for_every_member(tmp_path):
    _, store, m = await setup(tmp_path)
    link(store)
    try:
        a = await m.acquire("a")
        m.last_use.update(a=time.monotonic() - 10, b=time.monotonic() - 10)
        async with m.lock:
            await m.unload_idle()
        assert all(d["state"] == "READY" for d in store.list("deployment"))
        m.release(a)
        async with m.lock:
            await m.unload_idle()
        assert all(d["state"] == "READY" for d in store.list("deployment"))
        m.last_use.update(a=time.monotonic() - 10, b=time.monotonic() - 10)
        async with m.lock:
            await m.unload_idle()
        assert all(d["state"] == "STOPPED" for d in store.list("deployment"))
    finally:
        await m.close()


async def test_bidirectional_switch_evicts_entire_units(tmp_path):
    _, store, m = await setup(tmp_path)
    link(store)
    third(store)
    observed_capacity(m)
    try:
        large = await m.acquire("c")
        m.release(large)
        m.host["gpus"][0]["free_mib"] = 3000
        small = await m.acquire("b")
        assert store.get("deployment", "c")["state"] == "STOPPED"
        assert all(store.get("deployment", i)["state"] == "READY" for i in ("a", "b"))
        m.release(small)
        large = await m.acquire("c")
        assert all(store.get("deployment", i)["state"] == "STOPPED" for i in ("a", "b"))
        assert store.get("deployment", "c")["state"] == "READY"
        m.release(large)
    finally:
        await m.close()


async def test_switch_waits_without_blocking_nested_requests(tmp_path):
    _, store, m = await setup(tmp_path)
    link(store)
    third(store)
    observed_capacity(m)
    try:
        large = await m.acquire("c")
        m.host["gpus"][0]["free_mib"] = 3000
        switch = asyncio.create_task(m.acquire("a"))
        await asyncio.sleep(0.05)
        assert not switch.done()
        assert store.get("deployment", "c")["state"] == "READY"
        nested = await asyncio.wait_for(m.acquire("c"), 1)
        m.release(nested)
        assert not switch.done()
        m.release(large)
        a = await switch
        assert all(store.get("deployment", i)["state"] == "READY" for i in ("a", "b"))
        switch_back = asyncio.create_task(m.acquire("c"))
        await asyncio.sleep(0.05)
        assert not switch_back.done()
        nested_member = await asyncio.wait_for(m.acquire("b"), 1)
        assert all(store.get("deployment", i)["state"] == "READY" for i in ("a", "b"))
        m.release(nested_member)
        m.release(a)
        c = await switch_back
        assert all(store.get("deployment", i)["state"] == "STOPPED" for i in ("a", "b"))
        m.release(c)
    finally:
        await m.close()


async def test_manual_unload_keeps_sibling_available_until_both_requests_finish(
    tmp_path,
):
    _, store, m = await setup(tmp_path)
    link(store)
    try:
        a = await m.acquire("a")
        draining = asyncio.Event()
        stopping = asyncio.create_task(
            m.stop("pair", progress=lambda _: draining.set())
        )
        await asyncio.wait_for(draining.wait(), 1)
        assert not stopping.done()
        assert store.get("deployment", "b")["state"] == "READY"

        # An in-flight request can still dispatch dependent work to a sibling.
        b = await asyncio.wait_for(m.acquire("b"), 1)
        m.release(a)
        assert await asyncio.wait({stopping}, timeout=0.05) == (
            set(),
            {stopping},
        )
        assert m.unit_busy(m.unit("pair"))
        assert all(d["state"] == "READY" for d in store.list("deployment"))

        m.release(b)
        await asyncio.wait_for(stopping, 2)
        assert all(d["state"] == "STOPPED" for d in store.list("deployment"))
        assert not m.draining
    finally:
        await m.close()


async def test_partial_launch_failure_rolls_back_all_new_members_and_restores_predecessor(
    tmp_path,
):
    _, store, m = await setup(tmp_path)
    link(store)
    third(store)
    failed = store.get("deployment", "b")
    failed["profile_snapshot"]["config"]["fail"] = True
    store.put("deployment", failed)
    try:
        large = await m.acquire("c")
        m.release(large)
        m.host["gpus"][0]["free_mib"] = 3000
        with pytest.raises(RuntimeError, match="exited"):
            await m.acquire("a")
        assert all(store.get("deployment", i)["state"] == "FAILED" for i in ("a", "b"))
        assert all(
            store.get("deployment", i)["reservation_active"] == 0 for i in ("a", "b")
        )
        assert store.get("deployment", "c")["state"] == "READY"
    finally:
        await m.close()


async def test_plan_expands_full_unit_and_pinned_units_are_not_automatic_victims(
    tmp_path,
):
    _, store, m = await setup(tmp_path)
    link(store, residency="pinned")
    third(store)
    try:
        await m.activate(["pair"], True)
        m.host["gpus"][0]["free_mib"] = 3000
        assert m.automatic_stops(["c"]) == []
        plan = m.validate(["c"], ["a"])
        assert set(plan["stops"]) == {"a", "b"}
        assert set(m.validate(["a"])["estimates"]) == {"a", "b"}
    finally:
        await m.close()


async def test_retired_supervised_group_endpoints_do_not_modify_records(
    tmp_path,
):
    app, store, m = await setup(tmp_path)
    group = store.put(
        "group",
        {
            "id": "old-group",
            "name": "Pair",
            "deployment_ids": ["a", "b"],
            "authorized_stops": [],
        },
    )
    original = {d["id"]: d for d in store.list("deployment")}
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            s = (await client.get("/api/status")).json()
            assert len(s["serving_deployments"]) == 2
            headers = {"X-Menagerie-Token": s["csrf_token"]}
            body = {
                "name": "Pair",
                "member_ids": ["a", "b"],
                "residency": "on-demand",
                "allow_eviction": True,
            }
            response = await client.post(
                "/api/deployment-sets", json=body, headers=headers
            )
            assert response.status_code == 400, response.text
            assert {d["id"]: d for d in store.list("deployment")} == original
            assert store.list("deployment_set") == []
            for path in (
                "/api/groups",
                "/api/groups/old-group/validate",
                "/api/groups/old-group/activate",
                "/api/groups/old-group/stop",
                "/api/groups/old-group/convert?expected=1",
            ):
                assert (
                    await client.post(path, json=body, headers=headers)
                ).status_code == 404
            assert (await client.get("/api/registry/groups")).status_code == 404
            assert store.get("group", group["id"]) == group
    finally:
        await m.close()


async def test_partial_failure_is_degraded_and_pinned_catalog_never_advertises_half_pair(
    tmp_path,
):
    app, store, m = await setup(tmp_path)
    link(store, residency="pinned")
    for ident, value in (("a", "READY"), ("b", "FAILED")):
        store.put(
            "deployment",
            store.get("deployment", ident)
            | {
                "state": value,
                "failure_reason": "Engine exited" if value == "FAILED" else None,
            },
        )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            unit = (await client.get("/api/serving-deployments")).json()[0]
            assert unit["state"] == "DEGRADED"
            assert "Engine exited" in unit["lifecycle"]["failure"]
            assert (await client.get("/v1/models")).json()["data"] == []
    finally:
        # These synthetic states do not own any OS processes.
        for d in store.list("deployment"):
            store.put("deployment", d | {"state": "STOPPED"})
        await m.close()


async def test_membership_change_invalidates_review_token(tmp_path):
    _, store, m = await setup(tmp_path)
    try:
        plan = m.validate(["a"])
        link(store)
        with pytest.raises(Conflict, match="plan changed"):
            await m.activate(["a"], True, token=plan["plan_token"])
        assert store.list("session") == []
    finally:
        await m.close()


async def test_per_gpu_planning_does_not_evict_an_unrelated_gpu(tmp_path):
    _, store, m = await setup(tmp_path)
    link(store)
    b = store.get("deployment", "b")
    store.put("deployment", b | {"gpu": 1})
    third(store)
    c = store.get("deployment", "c")
    store.put("deployment", c | {"state": "READY", "reservation_active": 6000})
    observed_capacity(m)
    m.host["gpus"].append(
        {
            "index": 1,
            "total_mib": 16384,
            "free_mib": 3000,
            "used_mib": 13384,
            "temperature": 35,
        }
    )
    try:
        assert m.automatic_stops(["pair"]) == []
        store.put("deployment", store.get("deployment", "c") | {"gpu": 1})
        m.host["deployments"]["c"]["gpu_by_device_mib"] = {"1": 6000}
        assert m.automatic_stops(["pair"]) == ["c"]
    finally:
        store.put("deployment", store.get("deployment", "c") | {"state": "STOPPED"})
        await m.close()


async def test_auto_device_stops_count_residents_and_priority_gates_eviction(tmp_path):
    """Auto-device residents (gpu=None) count against the GPU they run on.

    On a single-GPU box the auto device is the default, so a resident must be
    a candidate whenever pressure arrives.  The incoming side only wins when
    its priority is at least as high as the resident's.
    """
    _, store, m = await setup(tmp_path)
    link(store)
    third(store)
    # Single-GPU box where everything runs on the auto device (the UI
    # default) instead of an explicit GPU index.
    for d in store.list("deployment"):
        store.put("deployment", d | {"gpu": None})
    observed_capacity(m)
    # c is the resident; the GPU is tight enough that the incoming pair
    # (2000 MiB each, observed) does not fit unless it is evicted.
    store.put(
        "deployment",
        store.get("deployment", "c") | {"state": "READY", "reservation_active": 6000},
    )
    m.host["gpus"][0]["free_mib"] = 3000
    try:
        # Equal priority (50): the resident is counted and selected.
        assert m.automatic_stops(["a"]) == ["c"]
        # The user-facing plan hands the same stops into validate.
        assert m.plan(["a"])["stops"] == ["c"]
        # A strictly higher resident is protected; pressure alone cannot
        # pull it down.
        store.put(
            "deployment",
            store.get("deployment", "c") | {"priority": 90},
        )
        assert m.automatic_stops(["a"]) == []
    finally:
        store.put("deployment", store.get("deployment", "c") | {"state": "STOPPED"})
        await m.close()


async def test_missing_model_estimate_does_not_hide_measured_gpu_pressure(
    tmp_path, monkeypatch
):
    app, store, m = await setup(tmp_path)
    link(store)
    third(store)
    observed_capacity(m)
    resident = store.get("deployment", "c")
    ready = resident | {"state": "READY", "allow_eviction": True, "gpu": None}
    m.host["deployments"]["c"] = {"gpu_mib": 6000}
    store.put("deployment", ready)
    headroom = m.settings()["gpu_headroom_mib"]
    estimate = m.estimate
    monkeypatch.setattr(m, "estimate", lambda d: estimate(d) | {"peak_mib": None})
    try:
        # Missing weights/KV metadata alone must not trigger any eviction.
        m.host["gpus"][0]["free_mib"] = headroom
        assert m.automatic_stops(["pair"]) == []

        # Measured VRAM is below the reserve with an idle, opted-in resident.
        m.host["gpus"][0]["free_mib"] = headroom - 200
        assert m.plan(["pair"])["stops"] == ["c"]

        # The same pressure never overrides a deployment's unload policy.
        store.put("deployment", ready | {"allow_eviction": False})
        plan = m.plan(["pair"])
        assert plan["stops"] == []
        assert "GPU below desktop headroom gate" in plan["errors"]
        assert any(
            "protected from automatic unloading: Large" in error
            for error in plan["errors"]
        )

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            response = await client.post(
                "/v1/chat/completions",
                json={"model": "a", "messages": [{"role": "user", "content": "Hi"}]},
            )
        assert response.status_code == 503
        error = response.json()["error"]
        assert error["type"] == "deployment_unavailable"
        assert "protected from automatic unloading: Large" in error["message"]
        assert store.get("deployment", "c")["state"] == "READY"

        # Don't suggest unloading an active request or infer unknown placement.
        m.inflight["c"] = 1
        assert not any(
            "protected from automatic unloading" in error
            for error in m.plan(["pair"])["errors"]
        )
        m.inflight.pop("c")
        m.host["deployments"].pop("c")
        assert not any(
            "protected from automatic unloading" in error
            for error in m.plan(["pair"])["errors"]
        )
    finally:
        store.put("deployment", resident)
        await m.close()


async def test_live_membership_changes_are_rejected_and_members_can_be_separated(
    tmp_path,
):
    """Live membership edits are refused; when idle, a member may be
    removed or the whole pool deleted, keeping model files and pool revisions
    intact."""
    app, store, m = await setup(tmp_path)
    try:
        await m.activate(["a"], True)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {
                "X-Menagerie-Token": (await client.get("/api/status")).json()[
                    "csrf_token"
                ]
            }
            body = {
                "name": "Pair",
                "member_ids": ["a", "b"],
                "residency": "on-demand",
                "engine_pool": True,
                "runtime_id": "runtime",
                "port": port(),
                "gpu": 0,
                "max_loaded": 4,
                "priority": 50,
                "idle_timeout": 300,
                "allow_eviction": False,
                "queue_timeout": 300,
                "enabled": True,
            }
            response = await client.post(
                "/api/deployment-sets", json=body, headers=headers
            )
            assert response.status_code == 409
            assert store.list("deployment_set") == []
            assert store.get("deployment", "a")["state"] == "READY"
            await m.stop("a")
            response = await client.post(
                "/api/deployment-sets", json=body, headers=headers
            )
            unit = response.json()
            assert response.status_code == 200, response.text
            # A policy edit is permitted while the pool is idle; the shared
            # idle_timeout propagates to both members.
            changed = await client.post(
                f"/api/deployment-sets?expected={unit['revision']}",
                json=body | {"id": unit["id"], "idle_timeout": 900},
                headers=headers,
            )
            assert changed.status_code == 200, changed.text
            assert store.get("deployment_set", unit["id"])["idle_timeout"] == 900
            assert all(d["idle_timeout"] == 900 for d in store.list("deployment"))
            # Remove a single member: its deployment record is dropped but the
            # pool (and its remaining members) survives, and the model files
            # are never dropped.
            removed = await client.post(
                (
                    f"/api/deployment-sets/{unit['id']}/members/a/remove"
                    f"?expected={changed.json()['revision']}"
                ),
                json={},
                headers=headers,
            )
            assert removed.status_code == 200, removed.text
            pool = store.get("deployment_set", unit["id"])
            assert pool["member_ids"] == ["b"]
            assert pool["idle_timeout"] == 900
            assert "a" not in {d["id"] for d in store.list("deployment")}
            assert store.get("deployment", "b")["idle_timeout"] == 900
            # Delete the whole pool: the last member goes with it, the set is
            # gone, and model files + the runtime installation remain.
            deleted = await client.post(
                (
                    f"/api/deployment-sets/{unit['id']}/delete?expected="
                    f"{removed.json()['revision']}"
                ),
                json={},
                headers=headers,
            )
            assert deleted.status_code == 200, deleted.text
            pool_removed = next(
                event for event in store.events() if event["kind"] == "pool_deleted"
            )
            assert pool_removed["deployment_id"] == unit["id"]
            assert pool_removed["data"]["members"] == ["b"]
            assert pool_removed["data"]["member_ids"] == ["b"]
            assert store.list("deployment_set") == []
            assert store.list("deployment") == []
            assert "weights" in {d["id"] for d in store.list("artifact")}
    finally:
        await m.close()


async def wait_job(store, ident):
    async with asyncio.timeout(15):
        while True:
            job = store.get("job", ident)
            if job["state"] not in {"QUEUED", "RUNNING"}:
                assert job["state"] == "SUCCEEDED", job.get("error")
                return job
            await asyncio.sleep(0.02)


async def test_public_api_launch_and_member_stop_control_the_complete_deployment(
    tmp_path,
):
    app, store, m = await setup(tmp_path)
    link(store)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {
                "X-Menagerie-Token": (await client.get("/api/status")).json()[
                    "csrf_token"
                ]
            }
            unreviewed = await client.post(
                "/api/serving-deployments/pair/start", json={}, headers=headers
            )
            assert unreviewed.status_code == 409
            plan = (
                await client.post(
                    "/api/serving-deployments/pair/validate", json={}, headers=headers
                )
            ).json()
            assert set(plan["estimates"]) == {"a", "b"}
            launched = await client.post(
                "/api/serving-deployments/pair/start",
                json={"override": True, "plan_token": plan["plan_token"]},
                headers=headers,
            )
            assert launched.status_code == 200, launched.text
            await wait_job(store, launched.json()["id"])
            assert all(d["state"] == "READY" for d in store.list("deployment"))
            assert {
                r["id"] for r in (await client.get("/v1/models")).json()["data"]
            } == {"a", "b"}
            a = await m.acquire("a")
            stopped = await client.post(
                "/api/deployments/b/stop", json={}, headers=headers
            )
            await asyncio.sleep(0.05)
            assert all(d["state"] == "READY" for d in store.list("deployment"))
            b = await asyncio.wait_for(m.acquire("b"), 1)
            m.release(b)
            m.release(a)
            await wait_job(store, stopped.json()["id"])
            assert all(d["state"] == "STOPPED" for d in store.list("deployment"))
            activation = store.list("activation")[0]
            restored = await client.post(
                f"/api/history/activations/{activation['id']}/restore",
                json={},
                headers=headers,
            )
            assert restored.status_code == 200, restored.text
            assert len(restored.json()["member_ids"]) == 2
            restored_unit = m.unit(restored.json()["id"])
            assert restored_unit["engine_pool"]
            assert restored_unit["runtime_id"] == "runtime"
            assert all(d["port"] is None for d in restored_unit["members"])
            assert not restored_unit["enabled"]
            assert all(d["state"] == "STOPPED" for d in restored_unit["members"])
    finally:
        await m.close()


async def test_pressure_never_splits_a_deployment_or_unloads_a_busy_member(
    tmp_path, monkeypatch
):
    from controlplane import telemetry

    _, store, m = await setup(tmp_path)
    link(store, residency="evictable")
    try:
        await m.activate(["pair"], True)
        a = await m.acquire("a")

        def pressure():
            value = baseline()
            value["ts"] = time.time()
            value["gpus"][0]["free_mib"] = 1000
            return value

        monkeypatch.setattr(telemetry, "sample", pressure)
        m.loop_task = asyncio.create_task(m.monitor())
        await asyncio.sleep(0.1)
        assert all(d["state"] == "READY" for d in store.list("deployment"))
        m.release(a)
        async with asyncio.timeout(6):
            while any(d["state"] != "STOPPED" for d in store.list("deployment")):
                await asyncio.sleep(0.05)
    finally:
        await m.close()


async def test_pinned_restart_restores_whole_unit_but_manual_unload_stays_unloaded(
    tmp_path, monkeypatch
):
    from controlplane import telemetry

    _, store, m = await setup(tmp_path)
    link(store, residency="pinned")
    monkeypatch.setattr(telemetry, "sample", lambda: baseline() | {"ts": time.time()})
    await m.activate(["pair"], True)
    await m.close()
    restarted = Manager(store)
    try:
        await restarted.start()
        async with asyncio.timeout(8):
            while not all(d["state"] == "READY" for d in store.list("deployment")):
                await asyncio.sleep(0.05)
        await restarted.stop("pair")
    finally:
        await restarted.close()
    again = Manager(store)
    try:
        await again.start()
        await asyncio.sleep(0.05)
        assert all(d["state"] == "STOPPED" for d in store.list("deployment"))
        assert not any(d.get("resume_on_boot") for d in store.list("deployment"))
    finally:
        await again.close()


async def test_switch_timeout_does_not_interrupt_busy_predecessor(tmp_path):
    _, store, m = await setup(tmp_path)
    link(store, queue_timeout=1)
    third(store)
    observed_capacity(m)
    store.put("deployment", store.get("deployment", "c") | {"queue_timeout": 5})
    try:
        c = await m.acquire("c")
        m.host["gpus"][0]["free_mib"] = 3000
        with pytest.raises(TimeoutError):
            await m.acquire("a")
        assert store.get("deployment", "c")["state"] == "READY"
        assert all(store.get("deployment", i)["state"] == "STOPPED" for i in ("a", "b"))
        assert m.waiting == 0
        m.release(c)
    finally:
        await m.close()


def pool_body(**overrides):
    """A complete pool body; every shared field must be present."""
    return {
        "name": "Pair",
        "engine_pool": True,
        "runtime_id": "runtime",
        "gpu": None,
        "port": port(),
        "max_loaded": 4,
        "residency": "on-demand",
        "priority": 50,
        "idle_timeout": 300,
        "allow_eviction": False,
        "enabled": True,
        "queue_timeout": 300,
    } | overrides


async def test_pool_save_rejects_partial_bodies_and_clears_only_explicit_nulls(
    tmp_path,
):
    app, store, m = await setup(tmp_path)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {
                "X-Menagerie-Token": (await client.get("/api/status")).json()[
                    "csrf_token"
                ]
            }
            body = pool_body()
            partial = {k: v for k, v in body.items() if k != "gpu"}
            response = await client.post(
                "/api/deployment-sets", json=partial, headers=headers
            )
            assert response.status_code == 400, response.text
            assert "complete pool configuration" in response.text
            assert "gpu" in response.text
            assert store.list("deployment_set") == []

            response = await client.post(
                "/api/deployment-sets", json=body | {"gpu": 0}, headers=headers
            )
            assert response.status_code == 200, response.text
            saved = response.json()
            assert saved["gpu"] == 0

            response = await client.post(
                f"/api/deployment-sets?expected={saved['revision']}",
                json=body | {"id": saved["id"], "gpu": None},
                headers=headers,
            )
            assert response.status_code == 200, response.text
            assert response.json()["gpu"] is None
            assert store.get("deployment_set", saved["id"])["gpu"] is None
    finally:
        await m.close()


async def test_pool_member_save_applies_explicit_nested_nulls(tmp_path):
    app, store, m = await setup(tmp_path)
    store.put("template", {"id": "custom", "kind": "custom", "artifact_id": "weights"})
    draft = {
        k: v
        for k, v in store.get("deployment", "a").items()
        if k in Deployment.model_fields and k != "id"
    } | {"name": "Pooled", "alias": "pooled", "port": port()}
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {
                "X-Menagerie-Token": (await client.get("/api/status")).json()[
                    "csrf_token"
                ]
            }
            body = pool_body(
                name="Solo",
                members=[
                    draft
                    | {"template_override": {"source": "custom", "asset_id": "custom"}}
                ],
            )
            response = await client.post(
                "/api/deployment-sets", json=body, headers=headers
            )
            assert response.status_code == 200, response.text
            unit = response.json()
            member_id = unit["member_ids"][0]
            assert store.get("deployment", member_id)["template_override"] == {
                "source": "custom",
                "asset_id": "custom",
            }

            response = await client.post(
                f"/api/deployment-sets?expected={unit['revision']}",
                json=body
                | {
                    "id": unit["id"],
                    "members": [draft | {"id": member_id, "template_override": None}],
                },
                headers=headers,
            )
            assert response.status_code == 200, response.text
            assert store.get("deployment", member_id)["template_override"] is None
    finally:
        await m.close()


async def test_shared_stream_reports_live_throughput_without_changing_client_events(
    tmp_path, monkeypatch
):
    app, store, m = await setup(tmp_path)
    link(store, engine_pool=True, runtime_id="runtime", port=port())
    continue_upstream = asyncio.Event()
    sent_intermediate = asyncio.Event()
    finish_stream = b'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"predicted_per_second":40}}\n\ndata: [DONE]\n\n'

    class TimedStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"choices":[{"delta":{"content":"test"},"finish_reason":null}],"tim'
            yield b'ings":{"prompt_per_second":120,"predicted_per_second":42.6}}\r\n\r\n'
            sent_intermediate.set()
            await continue_upstream.wait()
            yield finish_stream

    deployment = store.get("deployment", "a")

    async def acquire(alias):
        assert alias == "a"
        m.inflight["a"] = 1
        return deployment

    async def upstream(request, *, stream):
        assert stream
        assert b'"timings_per_token":true' in request.content
        return httpx.Response(200, stream=TimedStream())

    monkeypatch.setattr(m, "acquire", acquire)
    monkeypatch.setattr(m.client, "send", upstream)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            async with asyncio.TaskGroup() as tasks:
                response = tasks.create_task(
                    client.post(
                        "/v1/chat/completions",
                        json={"model": "a", "messages": [], "stream": True},
                    )
                )
                try:
                    await asyncio.wait_for(sent_intermediate.wait(), 3)
                    current = (await client.get("/api/status")).json()[
                        "current_request_throughput"
                    ]
                    assert current["deployment_id"] == "a"
                    assert current["generation_tok_s"] == 42.6
                    assert current["prefill_tok_s"] == 120
                finally:
                    continue_upstream.set()
            assert response.result().status_code == 200
            assert response.result().content == (
                b'data: {"choices":[{"delta":{"content":"test"},"finish_reason":null}]}\r\n\r\n'
                + finish_stream
            )
            completed = (await client.get("/api/status")).json()
            assert completed["current_request_throughput"] is None
            assert completed["latest_request_throughput"]["generation_tok_s"] == 40
    finally:
        await m.close()


async def test_moves_existing_native_member_and_limits_only_router_residency(tmp_path):
    app, store, manager = await setup(tmp_path)
    for d in store.list("deployment"):
        store.put(
            "deployment", d | {"residency": "on-demand", "gpu": None, "port": None}
        )
    target = link(
        store,
        ids=("a",),
        max_loaded=4,
        engine_pool=True,
        runtime_id="runtime",
        gpu=None,
        port=port(),
        allow_eviction=False,
    )
    source = store.put(
        "deployment_set", pool_body(id="source", member_ids=["b"], allow_eviction=True)
    )
    original = store.get("deployment", "b")
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {
                "X-Menagerie-Token": (await client.get("/api/status")).json()[
                    "csrf_token"
                ]
            }
            path = "/api/deployment-sets/source/members/b/move"
            move = {
                "destination_id": target["id"],
                "source_revision": source["revision"],
                "destination_revision": target["revision"],
                "router_swap_limit": 1,
            }
            assert (
                await client.post(
                    path, headers=headers, json=move | {"source_revision": -1}
                )
            ).status_code == 409
            manager.inflight["a"] = 1
            assert (
                await client.post(path, headers=headers, json=move)
            ).status_code == 409
            manager.inflight["a"] = 0

            response = await client.post(path, headers=headers, json=move)
            assert response.status_code == 200, response.text
            assert response.json()["member_ids"] == ["a", "b"]
            assert response.json()["allow_eviction"] is False
            assert store.get("deployment_set", source["id"])["member_ids"] == []
            moved = store.get("deployment", "b")
            for key in ("id", "name", "alias", "profile_snapshot", "config"):
                assert original[key] == moved[key]

            # Older editors that don't send the new optional field preserve it.
            target_pool = store.get("deployment_set", target["id"])
            body = {
                k: v
                for k, v in target_pool.items()
                if k in pool_body() or k in ("id", "member_ids")
            }
            saved = await client.post(
                f"/api/deployment-sets?expected={target_pool['revision']}",
                headers=headers,
                json=body,
            )
            assert saved.status_code == 200, saved.text
            assert saved.json()["router_swap_limit"] == 1

            for model in ("a", "b", "a"):
                r = await client.post(
                    "/v1/chat/completions",
                    json={"model": model, "messages": [], "stream": True},
                )
                assert r.status_code == 200, r.text
            a, b = [store.get("deployment", ident) for ident in ("a", "b")]
            assert a["pid"] == b["pid"]
            assert len(manager.processes) == 1
            args = store.get("session", a["session_id"])["argv"]
            assert args[args.index("--models-max") + 1] == "1"
    finally:
        await manager.close()
