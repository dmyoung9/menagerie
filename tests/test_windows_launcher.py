"""Launcher and shutdown checks run natively on Windows and Linux."""

import json
import socket
import sys
from pathlib import Path

import httpx
import pytest
from dashboard_client import dashboard_token

from controlplane import launcher
from controlplane.api import create_app
from controlplane.host import lock_file
from controlplane.update_supervisor import record, result


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture
def bootstrap(tmp_path, monkeypatch):
    script = tmp_path / "fixture entry.py"
    script.write_text(
        "import sys,time\n"
        f"sys.path.insert(0, {str(Path(__file__).resolve().parents[1])!r})\n"
        "from controlplane import telemetry\n"
        "telemetry.sample_hardware = lambda: ({'ts': time.time(), 'cpu_count': 8, 'ram_total_mib': 32768, 'ram_available_mib': 24000, 'gpus': [], 'processes': [], 'errors': []}, {})\n"
        "from controlplane.launcher import main\nmain()\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(
        launcher, "daemon_command", lambda: [sys.executable, str(script)]
    )


def test_launcher_restart_duplicate_and_state_preservation(tmp_path, bootstrap):
    state = tmp_path / "state space \u00e9 \u96ea"
    port, gateway = free_port(), free_port()
    while gateway == port:
        gateway = free_port()
    try:
        assert launcher.run(
            state=state, port=port, gateway_port=gateway, browser=False
        ).endswith(str(port))
        first = json.loads((state / "instance.json").read_text())["instance_id"]
        assert launcher.run(state=state, browser=False).endswith(str(port))
        assert json.loads((state / "instance.json").read_text())["instance_id"] == first
        sentinel = state / "preserved.txt"
        sentinel.write_text("synthetic saved state")
        launcher.run("stop", state=state, browser=False)
        assert launcher.instance(state) is None
        assert not (state / "instance.json").exists()
        launcher.run(state=state, port=port, gateway_port=gateway, browser=False)
        assert json.loads((state / "instance.json").read_text())["instance_id"] != first
        assert sentinel.read_text() == "synthetic saved state"
    finally:
        launcher.run("stop", state=state, browser=False)


def test_open_link_routes_to_verified_instance_at_its_actual_port(
    tmp_path, bootstrap, monkeypatch
):
    state = tmp_path / "link recipient"
    port, gateway = free_port(), free_port()
    while gateway == port:
        gateway = free_port()
    opened = []
    monkeypatch.setattr(
        launcher.webbrowser, "open", lambda url, new: opened.append(url) or True
    )
    model = "menagerie://open/models/repo/Example/Model?view=about"
    deployment = "menagerie://open/share?deployment=eyJ2IjoxfQ"
    try:
        # Cold click starts the recipient's daemon; warm click reuses even a nondefault port.
        assert launcher.open_shared_link(model, state, port, gateway).endswith(
            "/#/models/repo/Example/Model?view=about"
        )
        original = (state / "instance.json").read_bytes()
        launcher.open_shared_link(deployment, state)
        assert (state / "instance.json").read_bytes() == original
        assert opened == [
            f"http://127.0.0.1:{port}/#/models/repo/Example/Model?view=about",
            f"http://127.0.0.1:{port}/#/share?deployment=eyJ2IjoxfQ",
        ]
    finally:
        launcher.run("stop", state=state, browser=False)


def test_open_link_rejects_wrong_origin_and_host_selection_before_start(tmp_path):
    state = tmp_path / "must not create state"
    for uri in [
        "menagerie://untrusted.example/models/repo/Example/Model?view=about",
        "menagerie://open/share?deployment=eyJ2IjoxfQ&dashboard=http://wrong.example",
    ]:
        with pytest.raises(ValueError, match="supported Menagerie share link"):
            launcher.open_shared_link(uri, state)
    assert not state.exists()


def test_native_handler_parses_single_quoted_argument(monkeypatch):
    uri = "menagerie://open/models/repo/Example/Model?view=about"
    calls = []
    monkeypatch.setattr(launcher, "open_shared_link", lambda *args: calls.append(args))
    monkeypatch.setattr(sys, "argv", ["Menagerie.exe", "open-link", "--", uri])
    launcher.main()
    assert calls == [(uri, None, 8017, 8001, True)]


@pytest.mark.parametrize(
    "extra",
    [
        ["open-link", "--", "URI", "--no-browser"],
        ["open-link", "--", "URI", "--port", "8912"],
        ["open-link", "--state", "other", "--", "URI"],
        ["open-link", "--", "URI", "extra"],
        ["open-link", "URI"],
        ["open-link", "--"],
    ],
)
def test_native_handler_rejects_extra_or_missing_tokens(monkeypatch, extra):
    calls = []
    monkeypatch.setattr(launcher, "open_shared_link", lambda *args: calls.append(args))
    monkeypatch.setattr(sys, "argv", ["Menagerie.exe", *extra])
    with pytest.raises(SystemExit) as exc:
        launcher.main()
    assert exc.value.code == 2
    assert calls == []


def test_port_conflict_is_actionable(tmp_path, bootstrap):
    state = tmp_path / "state"
    with socket.socket() as occupied:
        occupied.bind(("127.0.0.1", 0))
        occupied.listen()
        with pytest.raises(RuntimeError, match="port conflicts"):
            launcher.run(
                state=state,
                port=free_port(),
                gateway_port=occupied.getsockname()[1],
                browser=False,
            )
        assert launcher.instance(state) is None
        assert occupied.fileno() != -1


def test_stop_refuses_unverifiable_owner(tmp_path):
    state = tmp_path / "state"
    state.mkdir()
    with lock_file(state / "daemon.lock"):
        with pytest.raises(RuntimeError, match="Another Menagerie"):
            launcher.run("stop", state=state, browser=False)


@pytest.mark.asyncio
async def test_shutdown_requires_token_origin_and_loopback(tmp_path):
    app = create_app(tmp_path / "state", dashboard_address="192.0.2.10")
    stopped = []
    app.state.request_shutdown = lambda: stopped.append(True)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        token = await dashboard_token(client)
        assert (await client.post("/api/daemon/shutdown", json={})).status_code == 403
        headers = {"X-Menagerie-Token": token, "Origin": "http://untrusted.test"}
        assert (
            await client.post("/api/daemon/shutdown", headers=headers, json={})
        ).status_code == 403
        headers.pop("Origin")
        assert (
            await client.post("/api/daemon/shutdown", headers=headers, json={})
        ).status_code == 200
        assert stopped == [True]
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://192.0.2.10"
    ) as client:
        assert (
            await client.post("/api/daemon/shutdown", headers=headers, json={})
        ).status_code == 403
    await app.state.manager.client.aclose()


def test_update_status_is_persisted_and_replaced(tmp_path):
    # This runs against the real filesystem on the Windows CI runner.
    record(tmp_path, "restarting", "4.0.0")
    assert result(tmp_path)["state"] == "restarting"
    record(tmp_path, "complete", "4.0.0")
    assert result(tmp_path) == {
        "state": "complete",
        "version": "4.0.0",
        "message": None,
    }


@pytest.mark.skipif(sys.platform != "win32", reason="Windows file handles")
def test_windows_reclaims_only_unlocked_partial_files(tmp_path):
    from filelock import FileLock

    from controlplane import storage_usage
    from controlplane.store import Store

    store = Store(tmp_path)
    repo = "models--test--model"
    hub = store.root / "models" / "hf"
    blobs = hub / repo / "blobs"
    locks = hub / ".locks" / repo
    blobs.mkdir(parents=True)
    locks.mkdir(parents=True)
    stale = blobs / ("a" * 64 + ".01ab23cd.incomplete")
    held = blobs / ("b" * 64 + ".incomplete")
    complete = blobs / ("a" * 64)
    for path in (stale, held, complete):
        path.write_bytes(b"fixture")

    with FileLock(locks / ("b" * 64 + ".lock")):
        assert storage_usage.reclaim_partials(store) == {
            "removed": 1,
            "bytes": 7,
            "skipped": 1,
        }
        assert not stale.exists()
        assert held.read_bytes() == complete.read_bytes() == b"fixture"
