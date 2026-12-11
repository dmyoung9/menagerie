import asyncio
import json
import socket
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from controlplane import update_coordinator
from controlplane.app_update_install import UpdateError
from controlplane.store import Store
from controlplane.update_coordinator import CoordinatedUpdate
from controlplane.update_supervisor import identity, record, result


class Installer:
    def __init__(self):
        self.ready = asyncio.Event()

    async def start(self, version, **kwargs):
        async def stage():
            await self.ready.wait()

        self.task = asyncio.create_task(stage())
        self.version = version

    def snapshot(self):
        return {
            "state": "ready" if self.ready.is_set() else "downloading",
            "version": self.version,
            "message": None,
        }


@pytest.fixture
def operation(tmp_path):
    store = Store(tmp_path)
    store.path.chmod(0o600)
    (tmp_path / "app-updates").mkdir(mode=0o700)
    stop = asyncio.Event()
    app = SimpleNamespace(state=SimpleNamespace(request_shutdown=stop.set))
    installer = Installer()
    manager = SimpleNamespace(waiting=0, inflight={}, stopping=False)
    jobs = SimpleNamespace(download_tasks={})
    parent, child = socket.socketpair()
    with parent, child:
        op = CoordinatedUpdate(app, installer, store, manager, jobs, child)
        yield op, store, stop, parent


async def test_one_action_waits_for_requests_and_downloads(operation):
    op, store, stop, pipe = operation
    version = "4.0.0"
    download = asyncio.get_running_loop().create_future()
    op.jobs.download_tasks["model-download"] = download
    op.manager.inflight["model"] = 1
    await op.begin(version, approved_release=version, install_method="managed-linux")
    assert op.snapshot()["state"] == "downloading"
    op.installer.ready.set()
    await asyncio.sleep(0.03)
    assert op.snapshot()["state"] == "draining"
    with pytest.raises(UpdateError, match="already running"):
        await op.begin(
            version, approved_release=version, install_method="managed-linux"
        )
    assert not stop.is_set()
    download.set_result(None)
    await asyncio.sleep(0.28)
    assert not stop.is_set()
    op.manager.inflight["model"] = 0
    await asyncio.wait_for(op.task, 1)
    assert stop.is_set()
    assert result(store.root)["state"] == "restarting"
    assert json.loads(pipe.recv(4096)) == {
        "version": version,
        "identity": identity(store.root),
    }


async def test_wrong_registry_is_never_handed_off(operation):
    op, store, stop, pipe = operation
    version = "4.0.0"
    await op.begin(version, approved_release=version, install_method="managed-linux")
    store.path.rename(store.path.with_suffix(".original"))
    store.path.touch()
    op.installer.ready.set()
    await asyncio.wait_for(op.task, 1)
    assert not stop.is_set()
    assert result(store.root)["state"] == "failed"
    pipe.setblocking(False)
    with pytest.raises(BlockingIOError):
        pipe.recv(1)


def test_restart_status_file_is_closed_before_replace(tmp_path, monkeypatch):
    files = []
    original_open = tempfile.NamedTemporaryFile
    original_replace = Path.replace

    def tracked_open(*args, **kwargs):
        file = original_open(*args, **kwargs)
        files.append(file)
        return file

    def windows_replace(path, target):
        assert files[-1].closed, "Windows cannot replace an open temp file"
        return original_replace(path, target)

    monkeypatch.setattr(tempfile, "NamedTemporaryFile", tracked_open)
    monkeypatch.setattr(Path, "replace", windows_replace)
    record(tmp_path, "restarting", "4.0.0")
    record(tmp_path, "complete", "4.0.0")
    assert result(tmp_path)["state"] == "complete"
    assert sorted(p.name for p in (tmp_path / "app-updates").iterdir()) == [
        "restart.json"
    ]


async def test_status_write_failure_is_visible_and_does_not_stop_app(
    operation, monkeypatch
):
    op, _, stop, pipe = operation

    def failed_record(*args, **kwargs):
        raise PermissionError("restart status file could not be written")

    monkeypatch.setattr(update_coordinator, "record", failed_record)
    await op.begin("4.0.0", approved_release="4.0.0", install_method="managed-linux")
    op.installer.ready.set()
    await asyncio.wait_for(op.task, 1)
    assert op.snapshot()["state"] == "failed"
    assert "No update was installed" in op.snapshot()["message"]
    assert not stop.is_set()
    pipe.setblocking(False)
    with pytest.raises(BlockingIOError):
        pipe.recv(1)
