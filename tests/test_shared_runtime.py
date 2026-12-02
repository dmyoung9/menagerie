"""Keep the existing setup screens backed by one reviewed native router."""

import asyncio

import httpx
import pytest
from test_controlplane import baseline, port, seed

from controlplane.api import create_app


def draft(alias, **changes):
    return {
        "alias": alias,
        "name": alias.upper(),
        "port": port(),
        "queue_timeout": 5,
        "configuration": {
            "name": alias.upper(),
            "artifact_id": "weights",
            "runtime_id": "runtime",
        },
    } | changes


async def preview(client, data):
    response = await client.post("/api/shared-model-setups/preview", json=data)
    assert response.status_code == 200, response.text
    return response.json()


async def submit(client, data, token):
    return await client.post(
        "/api/shared-model-setups", json={"deployment": data, "reviewed_runtime": token}
    )


@pytest.fixture
async def sandbox(tmp_path):
    app = create_app(tmp_path / "state")
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    manager.host = baseline()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        client.headers["x-menagerie-token"] = (await client.get("/api/status")).json()[
            "csrf_token"
        ]
        try:
            yield client, store, manager
        finally:
            await manager.close()


async def test_creates_and_reuses_router_without_migrating_existing_records(sandbox):
    client, store, manager = sandbox
    before = store.get("deployment", "a")
    a, b = draft("first"), draft("second")
    response = await submit(client, a, (await preview(client, a))["token"])
    assert response.status_code == 200, response.text
    first = response.json()
    second_plan = await preview(client, b)
    assert second_plan["models"] == ["FIRST"]
    assert second_plan["reload"] is False
    response = await submit(client, b, second_plan["token"])
    assert response.status_code == 200, response.text
    second = response.json()
    assert manager.unit(first["id"])["member_ids"] == [first["id"], second["id"]]
    assert store.get("deployment", "a") == before
    assert not manager.processes
    assert manager.runtime_port(second) == first["port"]
    response = await client.get("/v1/models")
    assert {row["id"] for row in response.json()["data"]} >= {"first", "second"}


async def test_reload_waits_without_interrupting_and_keeps_one_worker(sandbox):
    client, store, manager = sandbox
    a, b = draft("first"), draft("second")
    first = (await submit(client, a, None)).json()
    stale = await preview(client, b)
    held = await manager.acquire("first")
    old_pid = held["pid"]
    assert (await submit(client, b, stale["token"])).status_code == 409
    plan = await preview(client, b)
    assert plan["reload"] is True
    assert (await submit(client, b, None)).status_code == 409
    adding = asyncio.create_task(submit(client, b, plan["token"]))
    async with asyncio.timeout(3):
        while not manager.draining:
            await asyncio.sleep(0.01)
    assert not adding.done()
    assert manager.owned(held)
    assert store.get("deployment", first["id"])["pid"] == old_pid
    manager.release(held)
    response = await adding
    assert response.status_code == 200, response.text
    second = response.json()
    assert len(manager.processes) == 1
    assert manager.runtime_port(second) == first["port"]
    member = await manager.acquire("second")
    manager.release(member)
    assert member["pid"] == store.get("deployment", first["id"])["pid"]
    assert not manager.draining


async def test_different_policy_and_pinned_modes_do_not_join(sandbox):
    client, _, manager = sandbox
    a, b, pinned = (
        draft("first"),
        draft("second", idle_timeout=0),
        draft("pinned", residency="pinned"),
    )
    first = (await submit(client, a, None)).json()
    assert (await preview(client, b))["models"] == []
    second = (await submit(client, b, None)).json()
    third = (await submit(client, pinned, None)).json()
    assert manager.unit(first["id"])["id"] != manager.unit(second["id"])["id"]
    assert not manager.unit(third["id"])["multi_model"]


async def test_failed_reload_restores_old_membership(sandbox, monkeypatch):
    client, store, manager = sandbox
    a, b = draft("first"), draft("second")
    first = (await submit(client, a, None)).json()
    held = await manager.acquire("first")
    manager.release(held)
    start = manager._start

    async def reject_new(ident, activation_id=None):
        if store.get("deployment", ident)["alias"] == "second":
            raise RuntimeError("synthetic failure")
        await start(ident, activation_id)

    monkeypatch.setattr(manager, "_start", reject_new)
    plan = await preview(client, b)
    response = await submit(client, b, plan["token"])
    assert response.status_code == 409, response.text
    assert "previous runtime was restarted" in response.json()["error"]
    assert manager.unit(first["id"])["member_ids"] == [first["id"]]
    assert all(m["alias"] != "second" for m in store.list("deployment"))
    assert manager.owned(store.get("deployment", first["id"]))
    assert not manager.draining
