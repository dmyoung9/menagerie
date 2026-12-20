"""Behavioral contracts for engine-led execution; all resources are synthetic."""

import asyncio
import sqlite3
import time

import httpx
import pytest
from dashboard_client import dashboard_token
from test_controlplane import baseline, port, seed

from controlplane import adapters, lifecycle, runtime_pool, runtime_protocol
from controlplane.api import create_app
from controlplane.resources import estimate
from controlplane.store import Store


def test_forks_share_protocol_and_capabilities_are_per_executable():
    for source in (None, "https://example.com/a-fork"):
        runtime = {"engine": "llama.cpp", "fork_url": source}
        assert not runtime_protocol.mechanisms(runtime, [])["fit"]
        assert runtime_protocol.mechanisms(runtime, ["fit"])["fit"]
    assert not runtime_protocol.mechanisms({"engine": "vllm"}, ["fit"])["fit"]


@pytest.mark.parametrize(
    "key", ["models-autoload", "models-memory-margin", "models-max"]
)
def test_shared_router_options_cannot_be_written_to_child_presets(key):
    runtime = {
        "execution_kind": "native",
        "capabilities": {"mechanisms": {"router": True}},
    }

    class SyntheticStore:
        def get(self, kind, ident):
            assert (kind, ident) == ("runtime", "engine")
            return runtime

    unit = {
        "engine_pool": True,
        "residency": "on-demand",
        "members": [{"profile_snapshot": {"runtime_id": "engine", "config": {key: 1}}}],
    }
    assert any(
        "Shared router settings" in error
        for error in runtime_pool.validate(unit, SyntheticStore())
    )
    with pytest.raises(ValueError, match="Shared router settings"):
        runtime_pool.preset(unit, SyntheticStore())


def test_automatic_values_and_observations_are_not_guessed():
    runtime = {
        "engine": "llama.cpp",
        "execution_kind": "native",
        "capabilities": {
            "formats": ["gguf"],
            "flags": ["fit", "ctx-size", "parallel", "gpu-layers"],
        },
    }
    artifact = {"format": "gguf", "size_bytes": 1024}
    config = {"fit": "on", "ctx-size": 0, "parallel": -1, "gpu-layers": "auto"}
    assert (
        adapters.validate_profile({"config": config, "raw_args": []}, artifact, runtime)
        == []
    )
    assert estimate(artifact, {})["peak_mib"] is None
    assert estimate(artifact, {"gpu-layers": "auto"})["ram_mib"] is None
    observation = adapters.runtime_observation(
        {
            "is_sleeping": True,
            "default_generation_settings": {"n_ctx": 4096, "prompt": "private"},
            "chat_template": "private",
        }
    )
    assert observation["resolved"] == {"n_ctx": 4096}
    assert "private" not in str(observation)
    assert (
        lifecycle.runtime(
            {"enabled": True, "state": "READY", "runtime_observation": observation}
        )
        == "sleeping"
    )


def test_old_registry_is_refused_without_mutation(tmp_path):
    path = tmp_path / "registry.sqlite3"
    with sqlite3.connect(path) as connection:
        connection.execute("CREATE TABLE schema_version(version INTEGER PRIMARY KEY)")
        connection.execute("INSERT INTO schema_version VALUES(2)")
    before = path.read_bytes()
    with pytest.raises(ValueError, match="fresh state"):
        Store(tmp_path)
    assert path.read_bytes() == before


def test_schema_inspection_closes_its_read_only_handle(tmp_path, monkeypatch):
    Store(tmp_path)
    connect = sqlite3.connect
    inspected = []

    def tracked(*args, **kwargs):
        connection = connect(*args, **kwargs)
        if kwargs.get("uri"):
            inspected.append(connection)
        return connection

    monkeypatch.setattr(sqlite3, "connect", tracked)
    Store(tmp_path)
    assert len(inspected) == 1
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        inspected[0].execute("SELECT 1")


@pytest.mark.parametrize("manual", [False, True], ids=["request", "load-button"])
async def test_pool_routes_models_with_one_process_and_stops_as_one_unit(
    tmp_path, monkeypatch, manual
):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    manager.host = baseline()
    # Pooled members carry no port of their own; the single serving port and
    # the runtime/device are the pool's.
    for member in store.list("deployment"):
        store.put(
            "deployment",
            member | {"residency": "on-demand", "gpu": None, "port": None},
        )
    unit = store.put(
        "deployment_set",
        {
            "id": "pool",
            "name": "Pool",
            "engine_pool": True,
            "runtime_id": "runtime",
            "gpu": None,
            "port": port(),
            "max_loaded": 2,
            "member_ids": ["a", "b"],
            "residency": "on-demand",
            "idle_timeout": 1,
            "priority": 50,
            "enabled": True,
            "queue_timeout": 5,
            "allow_eviction": False,
        },
    )
    try:
        assert not runtime_pool.validate(manager.unit("pool"), store)
        starting, proceed = asyncio.Event(), asyncio.Event()
        start = manager._start

        async def pause_initial_start(ident, activation_id):
            if ident == "a":
                starting.set()
                await proceed.wait()
            await start(ident, activation_id)

        monkeypatch.setattr(manager, "_start", pause_initial_start)
        phases = []
        if manual:
            cold = asyncio.create_task(
                manager.load_model(
                    "b", manager.plan(["b"])["plan_token"], step=phases.append
                )
            )
        else:
            cold = asyncio.create_task(manager.acquire("b"))
        try:
            await asyncio.wait_for(starting.wait(), 3)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                response = await client.get("/api/deployments")
                response.raise_for_status()
                rows = {row["id"]: row for row in response.json()}
                assert rows["a"]["state"] == rows["b"]["state"] == "QUEUED"
                assert rows["a"]["router_start_target"] is False
                assert rows["b"]["router_start_target"] is True
                serving = await client.get("/api/serving-deployments")
                serving.raise_for_status()
                pool = next(row for row in serving.json() if row["id"] == "pool")
                assert {
                    member["id"]: member["router_start_target"]
                    for member in pool["members"]
                } == {"a": False, "b": True}
        finally:
            proceed.set()
            result = await cold
            if manual:
                assert result == {"model_id": "b", "residency": "resident"}
                assert phases == [
                    "Starting shared runtime",
                    "Loading model weights",
                    "Model loaded",
                ]
                await manager.unload_model("b")
            else:
                manager.release(result)
        assert manager.router_start_targets == {}
        first = await manager.acquire("a")
        manager.release(first)
        a, b = store.get("deployment", "a"), store.get("deployment", "b")
        assert a["pid"] == b["pid"]
        assert a["log_path"] == b["log_path"]
        assert len(manager.processes) == 1
        assert manager.runtime_port(b) == unit["port"]
        assert runtime_protocol.observation(store, b)["residency"] == "unloaded"
        session = store.get("session", a["session_id"])
        assert session["pool_aggregate"]
        assert "--models-autoload" in session["argv"]
        assert session["argv"][session["argv"].index("--models-max") + 1] == "0"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            response = await client.post(
                "/v1/chat/completions",
                json={"model": "b", "messages": [], "stream": True},
            )
            assert response.status_code == 200
            assert "[DONE]" in response.text
            assert (await client.get("/api/deployments/a/throughput")).json() == []
            (sample,) = (await client.get("/api/deployments/b/throughput")).json()
            assert sample["prefill_tok_s"] == 200
            assert sample["generation_tok_s"] == 50
        assert await manager.ready(b)
        b = store.get("deployment", "b")
        assert runtime_protocol.observation(store, b)["residency"] == "resident"
        assert runtime_protocol.observation(store, b)["memory"]["min"]["n_ctx"] == 4096
        revision = b["revision"]
        assert await manager.ready(b)
        assert store.get("deployment", "b")["revision"] == revision
        manager.last_use["a"] = manager.last_use["b"] = time.monotonic() - 60
        await manager.unload_idle()
        assert manager.owned(a)
        await manager.stop("pool")
        assert not manager.owned(a)
        assert all(m["state"] == "STOPPED" for m in store.list("deployment"))
        assert not manager.processes
        # No silent conversion of pinned/grouped residency into native LRU.
        assert runtime_pool.validate(
            manager.unit("pool") | {"residency": "pinned"}, store
        )
        assert unit["engine_pool"]
        default_alias = store.get("deployment", "a") | {"alias": "DEFAULT"}
        store.put("deployment", default_alias)
        assert "[DEFAULT]" in runtime_pool.preset(manager.unit("pool"), store)
    finally:
        await manager.close()


async def test_gateway_forwards_inline_video_and_publishes_loaded_model_support(
    tmp_path,
):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    manager.host = baseline()
    for member in store.list("deployment"):
        store.put(
            "deployment", member | {"residency": "on-demand", "gpu": None, "port": None}
        )
    store.put(
        "deployment_set",
        {
            "id": "pool",
            "name": "Pool",
            "engine_pool": True,
            "runtime_id": "runtime",
            "gpu": None,
            "port": port(),
            "max_loaded": 2,
            "member_ids": ["a", "b"],
            "residency": "on-demand",
            "idle_timeout": 60,
            "priority": 50,
            "enabled": True,
            "queue_timeout": 15,
            "allow_eviction": False,
        },
    )
    # Raw inline base64 must arrive at the engine, not become an image URL or
    # a persisted part of Menagerie request history. The fixture does not decode.
    data = "AAECAwQFBgc="
    body = {
        "model": "a",
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "input_video", "input_video": {"data": data}},
                    {"type": "text", "text": "Describe the clip."},
                ],
            }
        ],
    }
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:

            async def video_metadata():
                rows = (await client.get("/v1/models")).json()["data"]
                return {
                    row["id"]: row.get("architecture", {}).get("input_modalities")
                    for row in rows
                }

            before = await video_metadata()
            assert before.get("a") is None
            for stream in (False, True):
                res = await client.post(
                    "/v1/chat/completions", json=body | {"stream": stream}
                )
                assert res.status_code == 200, res.text
                assert (
                    "[DONE]" in res.text
                    if stream
                    else res.json()["choices"][0]["message"]["content"]
                    == "fixture response"
                )
            d = store.get("deployment", "a")
            assert await manager.ready(d)
            assert (
                "input_video" in runtime_protocol.observation(store, d)["capabilities"]
            )
            await manager.ready(store.get("deployment", "b"))
            assert await video_metadata() == {
                "a": ["text", "image", "video"],
                "b": None,
            }
            status = (await client.get("/api/status")).json()
            headers = {"X-Menagerie-Token": status["csrf_token"]}
            preview = {"configuration": d["profile_snapshot"], "deployment_id": "a"}
            res = await client.post(
                "/api/capabilities/preview", json=preview, headers=headers
            )
            assert res.json()["effective"]["input_video"]["status"] == "supported"
            changed = preview | {
                "configuration": d["profile_snapshot"] | {"config": {"ctx-size": 8192}}
            }
            res = await client.post(
                "/api/capabilities/preview", json=changed, headers=headers
            )
            assert res.json()["effective"]["input_video"]["status"] != "supported"
            assert data not in (await client.get("/api/history/requests")).text
            await manager.stop("pool")
            assert (await video_metadata()).get("a") is None
    finally:
        await manager.close()


async def test_native_idle_has_one_owner_and_device_visibility_is_optional(tmp_path):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    runtime = store.get("runtime", "runtime")
    d = store.get("deployment", "a") | {"residency": "on-demand", "gpu": None}
    store.put("deployment", d)
    artifact = store.get("artifact", "weights")
    try:
        spec = adapters.launch_spec(
            d, d["profile_snapshot"], artifact, runtime, tmp_path, store
        )
        assert "CUDA_VISIBLE_DEVICES" not in spec["env"]
        assert "--sleep-idle-seconds" in spec["argv"]
        assert "--gpu-layers" not in spec["argv"]
        pinned = adapters.launch_spec(
            d | {"residency": "pinned", "gpu": 1},
            d["profile_snapshot"],
            artifact,
            runtime,
            tmp_path,
            store,
        )
        assert "--sleep-idle-seconds" not in pinned["argv"]
        assert pinned["env"]["CUDA_VISIBLE_DEVICES"] == "1"
        store.put("deployment", d | {"state": "READY"})
        manager.last_use["a"] = time.monotonic() - 1000
        await manager.unload_idle()
        assert store.get("deployment", "a")["state"] == "READY"
    finally:
        await manager.close()


async def test_pool_api_rejects_incompatible_policy_atomically(tmp_path):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    before = store.list("deployment_set")
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            token = await dashboard_token(client)
            response = await client.post(
                "/api/deployment-sets",
                headers={"X-Menagerie-Token": token},
                json={
                    "name": "Invalid pool",
                    "member_ids": ["a", "b"],
                    "engine_pool": True,
                    "runtime_id": "runtime",
                    "gpu": 0,
                    "port": port(),
                    "residency": "pinned",
                    "max_loaded": 4,
                    "priority": 50,
                    "idle_timeout": 300,
                    "allow_eviction": False,
                    "queue_timeout": 300,
                    "enabled": True,
                },
            )
            assert response.status_code == 400
            assert "on-demand" in response.text
            assert store.list("deployment_set") == before
    finally:
        await manager.close()


async def test_sleep_observation_never_wakes_model_or_changes_configuration_revision(
    tmp_path,
):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    d = store.put(
        "deployment",
        store.get("deployment", "a") | {"state": "READY", "residency": "on-demand"},
    )
    calls = []

    def response(request):
        calls.append(request.url.path)
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/props":
            return httpx.Response(
                200,
                json={
                    "is_sleeping": True,
                    "default_generation_settings": {"n_ctx": 8192},
                    "prompt": "not retained",
                },
            )
        raise AssertionError("Sleep observation must not wake the model")

    await manager.client.aclose()
    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(response))
    try:
        assert await manager.ready(d)
        assert calls == ["/health", "/props"]
        assert store.get("deployment", "a")["revision"] == d["revision"]
        observation = runtime_protocol.observation(store, d)
        assert observation["residency"] == "sleeping"
        assert "not retained" not in str(observation)
    finally:
        await manager.close()


async def test_live_pool_throughput_uses_matching_active_slot_token_counts(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    d = store.get("deployment", "a")
    d = store.put("deployment", d | {"state": "READY", "session_id": "session"})
    feed = store.put(
        "runtime_observation",
        {"id": "a", "session_id": "session", "facts": {"residency": "resident"}},
    )
    serving_port = port()
    monkeypatch.setattr(
        manager, "unit", lambda _: {"engine_pool": True, "port": serving_port}
    )
    tasks = [
        {
            "id": 0,
            "id_task": 14,
            "is_processing": True,
            "next_token": [{"n_decoded": 40}],
        },
        {
            "id": 1,
            "id_task": 11,
            "is_processing": False,
            "next_token": [{"n_decoded": 500}],
        },
    ]
    calls = []

    async def upstream(url, *, params, timeout):
        assert url == f"http://127.0.0.1:{serving_port}/slots"
        assert params == {"model": "a"}
        calls.append(url)
        return httpx.Response(200, json=tasks)

    monkeypatch.setattr(manager.client, "get", upstream)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:

            async def current():
                return (await client.get("/api/status")).json()[
                    "current_request_throughput"
                ]

            await manager.sample_slot_throughput([d])
            assert not calls  # Never poll an idle pool member.
            manager.inflight["a"] = 1
            await manager.sample_slot_throughput([d])
            assert await current() is None

            tasks[0]["next_token"][0]["n_decoded"] += 18
            manager.slot_samples["a"] = ("session", time.monotonic() - 2, {(0, 14): 40})
            await manager.sample_slot_throughput([d])
            sample = await current()
            assert sample["deployment_id"] == "a"
            assert sample["generation_tok_s"] == pytest.approx(9, abs=0.5)
            assert sample["prefill_tok_s"] is None

            tasks[0]["id_task"] = 15  # The slot was reused, not the same request.
            await manager.sample_slot_throughput([d])
            assert await current() is None

            manager.slot_throughput["a"] = sample
            manager.release(d)
            assert await current() is None
            store.put(
                "runtime_observation", feed | {"facts": {"residency": "unloaded"}}
            )
            manager.inflight["a"] = 1
            await manager.sample_slot_throughput([d])
            assert len(calls) == 3  # Do not probe unloaded members.
    finally:
        store.put("deployment", d | {"state": "STOPPED"})
        await manager.close()


async def test_switch_between_different_runtime_builds_without_changing_model_ids(
    tmp_path, monkeypatch
):
    """A compatible router is an optimization, not a prerequisite to switch."""
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    manager.host = baseline()
    base = store.get("runtime", "runtime")
    store.put("runtime", base | {"id": "alternate-runtime", "name": "Alternate build"})
    for alias, runtime, pool in (
        ("a", "runtime", "first-router"),
        ("b", "alternate-runtime", "second-router"),
    ):
        d = store.get("deployment", alias)
        store.put(
            "deployment",
            d
            | {
                "runtime_id": runtime,
                "residency": "on-demand",
                "gpu": 0,
                "port": None,
                "allow_eviction": True,
                "profile_snapshot": d["profile_snapshot"] | {"runtime_id": runtime},
            },
        )
        store.put(
            "deployment_set",
            {
                "id": pool,
                "name": pool,
                "member_ids": [alias],
                "engine_pool": True,
                "runtime_id": runtime,
                "gpu": 0,
                "port": port(),
                "residency": "on-demand",
                "max_loaded": 1,
                "allow_eviction": True,
                "enabled": True,
                "priority": 50,
                "idle_timeout": 300,
                "queue_timeout": 15,
            },
        )

    # This test exercises orchestration and rollback boundaries, not a real
    # hardware capacity estimate or the compatibility of any named fork.
    original_estimate = manager.estimate
    monkeypatch.setattr(
        manager,
        "estimate",
        lambda d: original_estimate(d) | {"peak_mib": None},
    )
    snapshots = []

    def after_unload():
        snapshots.append(set(manager.processes))
        return baseline() | {"ts": time.time()}

    monkeypatch.setattr(
        "controlplane.telemetry.sample_hardware", lambda: (after_unload(), {})
    )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            for active_model, previous in (("a", None), ("b", "a"), ("a", "b")):
                if previous:
                    manager.host["gpus"][0]["free_mib"] = 1800
                    manager.host["deployments"] = {
                        previous: {"gpu_mib": 6000, "gpu_by_device_mib": {"0": 6000}},
                    }
                response = await client.post(
                    "/v1/chat/completions", json={"model": active_model, "messages": []}
                )
                assert response.status_code == 200, response.text
                assert set(manager.processes) == {active_model}
                assert store.get("deployment", active_model)["alias"] == active_model
                if previous:
                    assert store.get("deployment", previous)["state"] == "STOPPED"
        assert snapshots == [set(), set()]
    finally:
        await manager.close()
