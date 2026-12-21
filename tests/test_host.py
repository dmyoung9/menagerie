"""Native host behavior with real, synthetic subprocesses; no inference."""

import asyncio
import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import psutil
import pytest

from controlplane import adapters, host, processes, telemetry

sample_host = telemetry.sample


async def _wait_for_death(pid):
    """Return True when the process at ``pid`` is alive, False when it has exited.

    Polls with ``psutil.Process(pid).is_running()`` up to 50 times (≈ 5 s
    total), catching ``psutil.NoSuchProcess`` when the process no longer
    exists. ``is_running()`` returns ``False`` for zombies, so the
    explicit status check was redundant.
    """
    for _ in range(50):
        try:
            alive = psutil.Process(pid).is_running()
        except psutil.NoSuchProcess:
            alive = False
        if not alive:
            break
        await asyncio.sleep(0.1)
    return alive


def test_state_precedence(tmp_path, monkeypatch):
    monkeypatch.setenv("MENAGERIE_STATE", str(tmp_path / "override"))
    assert host.state_path() == tmp_path / "override"
    assert host.state_path(tmp_path / "explicit") == tmp_path / "explicit"
    monkeypatch.delenv("MENAGERIE_STATE")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    if os.name == "nt":
        assert host.state_path() == tmp_path / "Menagerie"
    else:
        assert host.state_path() == Path.home() / ".local/state/menagerie"


def test_telemetry_windows_path_and_unavailable_load_average(monkeypatch):
    def disk_usage(path):
        assert isinstance(path, str)
        return SimpleNamespace(free=10 * 1024**3, total=20 * 1024**3)

    monkeypatch.setattr(telemetry.psutil, "disk_usage", disk_usage)
    monkeypatch.setattr(
        telemetry.psutil,
        "virtual_memory",
        lambda: SimpleNamespace(total=32768 * 1048576, available=24000 * 1048576),
    )
    monkeypatch.setattr(
        telemetry.psutil, "swap_memory", lambda: SimpleNamespace(used=0)
    )
    monkeypatch.setattr(
        telemetry.psutil,
        "Process",
        lambda: SimpleNamespace(cpu_affinity=lambda: [0, 1]),
    )
    monkeypatch.setattr(telemetry.psutil, "cpu_percent", lambda: 0)
    monkeypatch.delattr(telemetry.os, "getloadavg", raising=False)
    monkeypatch.setattr(telemetry, "executable", lambda name: "synthetic-nvidia-smi")
    monkeypatch.setattr(
        telemetry.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=1, stderr="Synthetic telemetry unavailable"
        ),
    )
    result = sample_host()
    assert "load_average" not in result
    assert result["disk_free_gib"] == 10
    assert result["gpus"] == []
    assert result["gpu_process_attribution"] is False
    assert result["errors"] == ["Synthetic telemetry unavailable"]


def test_gpu_process_samples_preserve_device_identity_without_exposing_uuids(
    monkeypatch,
):
    monkeypatch.setattr(
        telemetry.psutil, "disk_usage", lambda _: SimpleNamespace(free=1, total=2)
    )
    monkeypatch.setattr(
        telemetry.psutil,
        "virtual_memory",
        lambda: SimpleNamespace(total=100, available=50),
    )
    monkeypatch.setattr(
        telemetry.psutil, "swap_memory", lambda: SimpleNamespace(used=0)
    )
    monkeypatch.setattr(
        telemetry.psutil, "Process", lambda: SimpleNamespace(cpu_affinity=lambda: [0])
    )
    monkeypatch.setattr(telemetry.psutil, "cpu_percent", lambda: 0)
    monkeypatch.setattr(telemetry, "executable", lambda _: "synthetic-nvidia-smi")

    def query(argv, **kwargs):
        if "--query-gpu=" in argv[1]:
            output = "0,Example A,8192,1000,7192,10,40,50,100,GPU-SYNTHETIC-A\n1,Example B,16384,2000,14384,20,50,60,200,GPU-SYNTHETIC-B\n"
        else:
            output = "101,fixture-engine,500,GPU-SYNTHETIC-A\n101,fixture-engine,700,GPU-SYNTHETIC-B\n202,external,200,GPU-SYNTHETIC-A\n"
        return SimpleNamespace(returncode=0, stdout=output)

    monkeypatch.setattr(telemetry.subprocess, "run", query)
    result = sample_host()
    assert [p["gpu_index"] for p in result["processes"]] == [0, 1, 0]
    assert "GPU-SYNTHETIC" not in json.dumps(result)
    assert telemetry.gpu_process_usage(result, [101]) == 1200
    assert telemetry.gpu_process_usage(result, [101], 0) == 500
    assert telemetry.gpu_process_usage(result, [101], 1) == 700
    result["processes"][0]["gpu_index"] = None
    assert telemetry.gpu_process_usage(result, [101], 0) is None


def test_lock_excludes_other_process_and_recovers(tmp_path):
    path = tmp_path / "daemon.lock"
    script = "from pathlib import Path; from controlplane.host import lock_file; import sys; lock_file(Path(sys.argv[1]))"
    with host.lock_file(path):
        child = subprocess.run(
            [sys.executable, "-c", script, str(path)], capture_output=True, timeout=10
        )
        assert child.returncode != 0
        assert b"Another Menagerie process" in child.stderr
    with host.lock_file(path):
        pass


@pytest.mark.asyncio
async def test_argv_unicode_and_environment(tmp_path):
    script = tmp_path / "space \u00e9 fixture.py"
    script.write_text(
        "import json,sys; print(json.dumps(sys.argv[1:]))", encoding="utf-8"
    )
    arguments = ["path with spaces", "\u96ea", 'a"b', "trailing\\"]
    result = await adapters.command(
        [sys.executable, str(script), *arguments], adapters.environment({})
    )
    assert json.loads(result) == arguments
    if os.name == "nt":
        assert any(k.upper() == "SYSTEMROOT" for k in adapters.environment({}))


@pytest.mark.asyncio
async def test_missing_executable_has_actionable_error(tmp_path):
    with pytest.raises(ValueError, match="path, architecture and prerequisites"):
        await adapters.command([str(tmp_path / "missing-engine.exe")])


@pytest.mark.skipif(os.name != "nt", reason="Windows loader error reporting")
def test_windows_loader_failure_message():
    assert "required DLL missing" in processes.exit_reason(0xC0000135)
    assert "architecture" in processes.exit_reason(-1073741701)


@pytest.mark.asyncio
async def test_owned_tree_cleanup_and_stale_identity(tmp_path):
    script = tmp_path / "tree.py"
    script.write_text(
        "import subprocess,sys,time,signal\n"
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        "if hasattr(signal, 'SIGBREAK'): signal.signal(signal.SIGBREAK, signal.SIG_IGN)\n"
        "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(90)'])\n"
        "print(p.pid,flush=True)\ntime.sleep(90)\n",
        encoding="utf-8",
    )
    sentinel = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(90)"])
    worker = await processes.spawn(
        sys.executable, str(script), stdout=asyncio.subprocess.PIPE
    )
    identity = {
        "pid": worker.pid,
        "pid_started": psutil.Process(worker.pid).create_time(),
    }
    child = None
    try:
        child = int(await asyncio.wait_for(worker.stdout.readline(), 10))
        assert processes.owned(identity)
        assert not processes.owned(identity | {"pid_started": 0})
        await processes.terminate(identity | {"pid_started": 0}, grace=0)
        # A stale identity must not close the actual owner's Job Object either.
        assert worker.returncode is None
        await processes.terminate(identity, grace=0.1)
        await asyncio.wait_for(worker.wait(), 10)
        assert not await _wait_for_death(child)
        assert sentinel.poll() is None
    finally:
        await processes.terminate(identity, grace=0)
        sentinel.kill()
        sentinel.wait(timeout=10)
        if worker.returncode is None:
            worker.kill()
            await worker.wait()
        if child:
            try:
                psutil.Process(child).kill()
            except psutil.NoSuchProcess:
                pass


@pytest.mark.asyncio
async def test_probe_timeout_cleans_up(tmp_path):
    marker = tmp_path / "child.pid"
    script = tmp_path / "probe.py"
    script.write_text(
        "import subprocess,sys,time\n"
        "from pathlib import Path\n"
        "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(90)'])\n"
        "Path(sys.argv[1]).write_text(str(p.pid))\ntime.sleep(90)\n",
        encoding="utf-8",
    )
    with pytest.raises(asyncio.TimeoutError):
        await adapters.command([sys.executable, str(script), str(marker)], timeout=2)
    assert marker.exists()
    pid = int(marker.read_text())
    assert not await _wait_for_death(pid)


@pytest.mark.asyncio
async def test_cancel_during_process_creation_recovers_handle(monkeypatch):
    original = asyncio.create_subprocess_exec
    created = asyncio.Event()
    finish = asyncio.Event()
    children = []

    async def delayed(*args, **kwargs):
        child = await original(*args, **kwargs)
        children.append(child)
        created.set()
        await finish.wait()
        return child

    monkeypatch.setattr(asyncio, "create_subprocess_exec", delayed)
    task = asyncio.create_task(
        processes.spawn(sys.executable, "-c", "import time; time.sleep(90)")
    )
    await asyncio.wait_for(created.wait(), 10)
    task.cancel()
    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 10)
    assert children[0].returncode is not None
    assert children[0].pid not in processes._jobs


@pytest.mark.skipif(os.name != "nt", reason="Windows kill-on-close Job Object contract")
def test_daemon_crash_closes_worker_job(tmp_path):
    """When a Windows daemon crashes, its worker and grandchild are killed via the Job Object.

    On Linux a daemon crash does not automatically terminate its children; this
    test is platform-skipped because it verifies the Windows Job Object contract.
    """
    worker_marker = tmp_path / "worker.pid"
    grandchild_marker = tmp_path / "gc.pid"
    script = tmp_path / "daemon_crash.py"
    script.write_text(
        "import asyncio,sys,time\n"
        "from pathlib import Path\n"
        "from controlplane.processes import spawn\n"
        "async def main():\n"
        " gc=await spawn(sys.executable,'-c','import time; time.sleep(90)')\n"
        " Path(sys.argv[2]).write_text(str(gc.pid))\n"
        " w=await spawn(sys.executable,'-c','import time; time.sleep(90)')\n"
        " Path(sys.argv[1]).write_text(str(w.pid))\n"
        " await asyncio.sleep(90)\n"
        "asyncio.run(main())\n",
        encoding="utf-8",
    )
    daemon = subprocess.Popen(
        [sys.executable, str(script), str(worker_marker), str(grandchild_marker)],
        stdout=subprocess.PIPE,
        env={**os.environ, "PYTHONPATH": "."},
    )
    worker = None
    grandchild = None
    try:
        for _ in range(50):
            if worker_marker.exists():
                break
            import time

            time.sleep(0.1)
        assert worker_marker.exists()
        worker = int(worker_marker.read_text())
        assert psutil.pid_exists(worker)
        # Wait for the grandchild marker file.
        for _ in range(50):
            if grandchild_marker.exists():
                break
            import time

            time.sleep(0.1)
        assert grandchild_marker.exists()
        grandchild = int(grandchild_marker.read_text())
        daemon.kill()
        daemon.wait(timeout=10)
        for _ in range(100):
            if not psutil.pid_exists(worker):
                break
            import time

            time.sleep(0.1)
        assert not psutil.pid_exists(worker)
        for _ in range(50):
            if not psutil.pid_exists(grandchild):
                break
            import time

            time.sleep(0.1)
        assert not psutil.pid_exists(grandchild)
    finally:
        if daemon.poll() is None:
            daemon.kill()
            daemon.wait(timeout=10)
        if worker and psutil.pid_exists(worker):
            psutil.Process(worker).kill()
        if grandchild and psutil.pid_exists(grandchild):
            psutil.Process(grandchild).kill()


def test_occupied_port_rejected_on_bind():
    """Bound a socket on 127.0.0.1 and verify a second bind fails."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    with pytest.raises(OSError):
        socket.socket(socket.AF_INET, socket.SOCK_STREAM).bind(("127.0.0.1", port))
    listener.close()


@pytest.mark.asyncio
async def test_delayed_shutdown_cleans_child_tree(tmp_path):
    """A worker that ignores SIGTERM must be SIGKILLed after the grace period."""
    marker = tmp_path / "grandchild.pid"
    script = tmp_path / "ignore.py"
    script.write_text(
        "import subprocess,sys,time,signal\n"
        "from pathlib import Path\n"
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        "if hasattr(signal, 'SIGBREAK'): signal.signal(signal.SIGBREAK, signal.SIG_IGN)\n"
        "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(90)'])\n"
        "Path(sys.argv[1]).write_text(str(p.pid))\ntime.sleep(90)\n",
        encoding="utf-8",
    )
    worker = await processes.spawn(
        sys.executable, str(script), str(marker), stdout=asyncio.subprocess.PIPE
    )
    try:
        # Wait for the grandchild PID marker to be written.
        for _ in range(50):
            if marker.exists():
                break
            await asyncio.sleep(0.1)
        assert marker.exists()
        grandchild_pid = int(marker.read_text())
        identity = {
            "pid": worker.pid,
            "pid_started": psutil.Process(worker.pid).create_time(),
        }
        assert processes.owned(identity)
        # Grace period is too short; SIGKILL should follow SIGTERM.
        await processes.terminate(identity, grace=0.1)
        await asyncio.wait_for(worker.wait(), 10)
        assert worker.returncode is not None
        # Grandchild must also be dead after terminate.
        assert not await _wait_for_death(grandchild_pid)
    finally:
        if worker.returncode is None:
            worker.kill()
            await worker.wait()


@pytest.mark.asyncio
async def test_grandchild_dies_on_parent_termination(tmp_path):
    """When the daemon terminates its own worker, the grandchild must also die."""
    marker = tmp_path / "gc.pid"
    script = tmp_path / "tree.py"
    script.write_text(
        "import subprocess,sys,time\n"
        "from pathlib import Path\n"
        "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(90)'])\n"
        "Path(sys.argv[1]).write_text(str(p.pid))\ntime.sleep(90)\n",
        encoding="utf-8",
    )
    worker = await processes.spawn(
        sys.executable, str(script), str(marker), stdout=asyncio.subprocess.PIPE
    )
    child_pid = None
    try:
        assert worker.returncode is None
        identity = {
            "pid": worker.pid,
            "pid_started": psutil.Process(worker.pid).create_time(),
        }
        # Wait for the grandchild PID marker to be written.
        for _ in range(50):
            if marker.exists():
                break
            await asyncio.sleep(0.1)
        assert marker.exists()
        child_pid = int(marker.read_text())
        # Terminate with zero grace; SIGKILL cascades and kills the grandchild.
        await processes.terminate(identity, grace=0)
        await asyncio.wait_for(worker.wait(), 10)
        # Grandchild must also be dead.
        assert not await _wait_for_death(child_pid)
    finally:
        if worker.returncode is None:
            worker.kill()
            await worker.wait()
        if child_pid:
            try:
                psutil.Process(child_pid).kill()
            except psutil.NoSuchProcess:
                pass


@pytest.mark.skipif(os.name != "nt", reason="Windows daemon restart recovery")
@pytest.mark.asyncio
async def test_daemon_restart_recovery(tmp_path):
    """A Windows daemon crash terminates its child through the Job Object."""
    script = tmp_path / "daemon.py"
    script.write_text(
        "import asyncio,sys,os\n"
        "from controlplane.processes import spawn\n"
        "async def main():\n"
        " p=await spawn(sys.executable,'-c','import time; time.sleep(90)')\n"
        " print(p.pid,flush=True)\n"
        " await asyncio.sleep(90)\n"
        "asyncio.run(main())\n"
    )
    daemon = subprocess.Popen(
        [sys.executable, str(script)],
        stdout=subprocess.PIPE,
        env={**os.environ, "PYTHONPATH": "."},
    )
    try:
        worker = int(daemon.stdout.readline())
        assert psutil.pid_exists(worker)
        daemon.kill()
        daemon.wait(timeout=10)
        # The Job Object should kill the worker when the daemon exits.
        for _ in range(100):
            if not psutil.pid_exists(worker):
                break
            await asyncio.sleep(0.1)
        assert not psutil.pid_exists(worker)
    finally:
        if daemon.poll() is None:
            daemon.kill()
            daemon.wait(timeout=10)
        if worker and psutil.pid_exists(worker):
            psutil.Process(worker).kill()


@pytest.mark.asyncio
async def test_unrelated_process_survives_termination(tmp_path):
    """Terminating an owned daemon worker must not affect an unrelated background process.

    On POSIX this proves that ``os.killpg(pid, signal.SIGTERM/SIGKILL)`` targets
    only the process group owned by the worker PID, leaving unrelated processes
    in the same session untouched.  On Windows it proves that
    ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` only terminates processes assigned to
    that specific Job Object.
    """
    sentinel = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(90)"]
    )
    script = tmp_path / "worker.py"
    script.write_text(
        "import subprocess,sys,time\n"
        "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(90)'])\n"
        "print(p.pid,flush=True)\ntime.sleep(90)\n",
        encoding="utf-8",
    )
    worker = await processes.spawn(
        sys.executable, str(script), stdout=asyncio.subprocess.PIPE
    )
    grandchild_pid = None
    try:
        # Read grandchild PID from stdout.
        grandchild_pid = int(await asyncio.wait_for(worker.stdout.readline(), 10))
        identity = {
            "pid": worker.pid,
            "pid_started": psutil.Process(worker.pid).create_time(),
        }
        # Terminate only the owned worker tree.
        await processes.terminate(identity, grace=0)
        await asyncio.wait_for(worker.wait(), 10)
        assert worker.returncode is not None
        assert not await _wait_for_death(grandchild_pid)
        # The sentinel must survive the terminate call.
        assert sentinel.poll() is None, "unrelated process was terminated"
    finally:
        if worker.returncode is None:
            worker.kill()
            await worker.wait()
        sentinel.kill()
        sentinel.wait(timeout=10)
