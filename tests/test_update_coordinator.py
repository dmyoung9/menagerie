import asyncio
import json
import socket
from types import SimpleNamespace

import pytest

from controlplane.app_update_install import UpdateError
from controlplane.store import Store
from controlplane.update_coordinator import CoordinatedUpdate
from controlplane.update_supervisor import identity, result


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
