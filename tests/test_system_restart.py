"""Exercise the actual loopback launcher, API and CLI with a fake runtime."""

import argparse
import asyncio
import logging
import time

import httpx
import pytest
from test_controlplane import baseline, port, seed

from controlplane import __main__ as daemon
from controlplane import cli, telemetry
from controlplane.api import create_app
from controlplane.app_updates import AppUpdates
from controlplane.system_operations import SystemLog


async def test_cli_drains_and_restarts_the_listening_server(tmp_path, monkeypatch):
    monkeypatch.setattr(AppUpdates, "start", lambda self: None)
    monkeypatch.setattr(
        telemetry,
        "sample_hardware",
        lambda: (baseline() | {"ts": time.time()}, {}),
    )
    main_port, gateway_port = port(), port()
    path = tmp_path / "registry"
    from controlplane.store import Store

    store = Store(path)
    await seed(store, tmp_path)
    for row in store.list("deployment"):
        store.put("deployment", row | {"residency": "on-demand"})

    apps = []
    original = daemon.create_app

    def capture(*args, **kwargs):
        app = original(*args, **kwargs)
        apps.append(app)
        return app

    monkeypatch.setattr(daemon, "create_app", capture)
    args = argparse.Namespace(
        state=str(path),
        port=main_port,
        gateway_port=gateway_port,
        dashboard_address=None,
    )
    task = asyncio.create_task(daemon.serve(args))

    async def system(client, predicate=lambda _: True):
        async with asyncio.timeout(12):
            while True:
                try:
                    reply = await client.get("/api/system")
                    if reply.is_success and predicate(reply.json()):
                        return reply.json()
                except httpx.RequestError:
                    pass
                if task.done():
                    task.result()
                    pytest.fail("daemon stopped before it was ready")
                await asyncio.sleep(0.05)

    try:
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{main_port}", timeout=1, trust_env=False
        ) as client:
            first = await system(client)
            manager = apps[0].state.manager
            await manager.activate(["a"])
            manager.inflight["a"] = 1
            restart = asyncio.create_task(
                asyncio.to_thread(cli.restart_server, cli.Client(main_port, timeout=1))
            )
            try:
                draining = await system(
                    client, lambda r: r["restart_state"] == "draining"
                )
                assert draining["boot_id"] == first["boot_id"]
                assert not restart.done()
                assert manager.owned(store.get("deployment", "a"))
                token = (await client.get("/api/status")).json()["csrf_token"]
                assert (
                    await client.post(
                        "/api/system/restart",
                        json={},
                        headers={"X-Menagerie-Token": token},
                    )
                ).status_code == 503
            finally:
                manager.inflight["a"] = 0
                manager.request_changed.set()
            result = await asyncio.wait_for(restart, 18)
            assert result["boot_id"] != first["boot_id"]
            assert len(apps) == 2
            assert store.get("deployment", "a")["state"] == "STOPPED"
            events = store.events()
            assert not any(
                e["kind"] == "state" and e["data"].get("to") == "FAILED" for e in events
            )
            lifecycle = [e["data"] for e in events if e["kind"] == "daemon"]
            assert [e["state"] for e in lifecycle] == ["ready", "stopped", "ready"]
            assert lifecycle[1]["operation_id"] == lifecycle[2]["operation_id"]
            assert (
                "Graceful restart: work drained"
                in (await client.get("/api/system/logs")).json()["text"]
            )
    finally:
        if not task.done():
            apps[-1].state.request_shutdown()
        await asyncio.wait_for(task, 15)


async def test_lan_dashboard_allows_logs_and_coordinated_restart(tmp_path):
    base = "http://192.168.20.9"
    app = create_app(tmp_path, dashboard_address="192.168.20.9")
    restarted = asyncio.Event()
    app.state.request_restart = restarted.set
    app.state.system_log = SystemLog()
    app.state.system_log.handle(
        logging.LogRecord("menagerie", logging.INFO, "", 0, "token=synthetic", (), None)
    )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=base
        ) as client:
            status = (await client.get("/api/system")).json()
            assert status["restart_supported"] and status["logs_supported"]
            logs = await client.get("/api/system/logs")
            assert "token=[REDACTED]" in logs.json()["text"]
            assert "synthetic" not in logs.json()["text"]
            token = (await client.get("/api/status")).json()["csrf_token"]
            headers = {"X-Menagerie-Token": token}
            assert (
                await client.post("/api/system/restart", json={})
            ).status_code == 403
            assert (
                await client.post(
                    "/api/system/restart",
                    json={},
                    headers=headers | {"Origin": "http://example.org"},
                )
            ).status_code == 403
            assert (
                await client.get(
                    "/api/system/logs", headers={"Origin": "http://example.org"}
                )
            ).status_code == 403
            assert (
                await client.post("/api/daemon/shutdown", json={}, headers=headers)
            ).status_code == 403
            assert (await client.get("/v1/models")).status_code == 403
            response = await client.post(
                "/api/system/restart", json={}, headers=headers | {"Origin": base}
            )
            assert response.status_code == 202
            assert response.json()["boot_id"] == status["boot_id"]
            await asyncio.wait_for(restarted.wait(), timeout=2)
    finally:
        await app.state.manager.close()


async def test_graceful_restart_timeout_leaves_original_boot_serving(
    tmp_path, monkeypatch
):
    from controlplane import system_operations

    monkeypatch.setattr(system_operations, "DRAIN_SECONDS", 0.15)
    app = create_app(tmp_path)
    app.state.request_restart = lambda: pytest.fail("Busy server must not restart")
    manager = app.state.manager
    manager.inflight["synthetic"] = 1
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            token = (await client.get("/api/status")).json()["csrf_token"]
            requested = await client.post(
                "/api/system/restart", json={}, headers={"X-Menagerie-Token": token}
            )
            assert requested.status_code == 202
            await asyncio.wait_for(app.state.coordinated_restart.task, 2)
            status = (await client.get("/api/system")).json()
            assert status["boot_id"] == requested.json()["boot_id"]
            assert status["restart_state"] == "failed"
            assert "did not finish in time" in status["restart_error"]
            assert not manager.stopping
    finally:
        manager.inflight.clear()
        await manager.close()
