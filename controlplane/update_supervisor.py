"""Keep one managed server running while its application release changes."""

import json
import os
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing
from pathlib import Path

import httpx

from . import host
from .app_update_install import (
    REGISTRY,
    UpdateError,
    _lock,
    _owner_only,
    _pointer,
    _safe_update_path,
    _stage_root,
    _swap,
    managed_prefix,
    release_order,
)

HANDOFF_FD = "MENAGERIE_UPDATE_HANDOFF_FD"
BOOT_CHECK = "MENAGERIE_UPDATE_BOOT_CHECK"


def identity(state):
    if os.name == "nt":
        from .windows_update import identity as windows_identity

        return windows_identity(state)
    if not _owner_only(state, directory=True) or not _owner_only(state / REGISTRY):
        raise UpdateError("The registry does not belong to this managed installation.")
    return [
        [entry.st_dev, entry.st_ino]
        for entry in (state.stat(), (state / REGISTRY).stat())
    ]


def status_path(state):
    return state / "app-updates" / "restart.json"


def record(state, status, version, message=None):
    directory = _stage_root(state)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", dir=directory, delete=False, encoding="utf-8"
        ) as stream:
            temporary = Path(stream.name)
            json.dump(dict(state=status, version=version, message=message), stream)
            stream.flush()
            os.fsync(stream.fileno())
        # Windows does not allow replacement while this handle is open.
        temporary.replace(status_path(state))
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def result(state):
    path = status_path(state)
    try:
        if _safe_update_path(path) and path.stat().st_size < 4096:
            return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    return {}


def _inventory(state):
    """Compare persisted user inventory, not transient runtime status."""
    registry = state / REGISTRY
    with closing(sqlite3.connect(registry.as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute(
            "SELECT kind,id,data FROM objects WHERE kind IN "
            "('artifact','deployment','deployment_set','settings','template') "
            "ORDER BY kind,id"
        ).fetchall()
    transient = {
        "revision",
        "state",
        "state_since",
        "failure_reason",
        "pid",
        "pid_started",
        "reservation_active",
        "resume_on_boot",
        "session_id",
        "operation_id",
        "runtime_observation",
        "runtime_assignment",
    }
    catalog = []
    for kind, ident, raw in rows:
        data = json.loads(raw)
        if kind == "deployment":
            data = {key: value for key, value in data.items() if key not in transient}
        if kind == "artifact":
            location = data.get("local_path")
            data = (location, Path(location).is_file() if location else False)
        catalog.append((kind, ident, data))
    return catalog


def _ready(child, args, state, expected, saved_identity, inventory):
    with httpx.Client(trust_env=False, timeout=1.0) as client:
        deadline = time.monotonic() + 45
        while child.poll() is None and time.monotonic() < deadline:
            try:
                meta = json.loads((state / "instance.json").read_text())
                if meta["pid"] == child.pid:
                    status = (
                        client.get(f"http://127.0.0.1:{args.port}/api/status")
                        .raise_for_status()
                        .json()
                    )
                    gateway = (
                        client.get(f"http://127.0.0.1:{args.gateway_port}/health")
                        .raise_for_status()
                        .json()
                    )
                    if (
                        gateway["ok"]
                        and gateway["service"] == "menagerie"
                        and status["version"] == expected
                        and status["instance_id"] == meta["instance_id"]
                    ):
                        return (
                            status["state_path"] == str(state)
                            and identity(state) == saved_identity
                            and _inventory(state) == inventory
                        )
            except (OSError, ValueError, KeyError, sqlite3.Error, httpx.HTTPError):
                pass
            time.sleep(0.25)
    return False


def run(args):
    """Return None for ordinary unmanaged foreground execution."""
    try:
        prefix = managed_prefix()
    except UpdateError:
        return None

    os.umask(0o077)
    state = host.state_path(args.state)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not _owner_only(state, directory=True):
        return None
    argv = [
        "--state",
        str(state),
        "--port",
        str(args.port),
        "--gateway-port",
        str(args.gateway_port),
    ]
    if args.dashboard_address:
        argv.extend(["--dashboard-address", args.dashboard_address])
    try:
        supervisor_lock = _lock(prefix / ".update-supervisor.lock")
    except RuntimeError:
        raise UpdateError("This managed installation is already running.") from None
    current = _pointer(prefix, "current")
    stopping = False
    child = None

    def on_stop(signum, _frame):
        nonlocal stopping
        stopping = True
        if child is not None and child.poll() is None:
            child.send_signal(signum)

    original = {
        sig: signal.signal(sig, on_stop) for sig in (signal.SIGTERM, signal.SIGINT)
    }

    def start(release, candidate=False):
        parent, handoff = socket.socketpair()
        environment = os.environ | {HANDOFF_FD: str(handoff.fileno())}
        environment.pop(BOOT_CHECK, None)
        if candidate:
            environment[BOOT_CHECK] = "1"
        try:
            process = subprocess.Popen(
                [str(release / "bin/python"), "-I", "-m", "controlplane", *argv],
                pass_fds=(handoff.fileno(),),
                env=environment,
            )
        except BaseException:
            parent.close()
            raise
        finally:
            handoff.close()
        return process, parent

    def stop_candidate(process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=40)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    try:
        child, pipe = start(current)
        while True:
            code = child.wait()
            with pipe:
                pipe.settimeout(1)
                try:
                    raw = pipe.recv(4096)
                except TimeoutError:
                    raw = b""
            if stopping:
                return 0
            if code or not raw:
                return code if code >= 0 else 1
            target = None
            try:
                request = json.loads(raw)
                target = request["version"]
                release_order(target)
                saved_identity = request["identity"]
                if identity(state) != saved_identity:
                    raise UpdateError(
                        "The running registry changed. No update was installed."
                    )
                inventory = _inventory(state)
                if _pointer(prefix, "current") != current:
                    raise UpdateError(
                        "The active installation changed. No update was installed."
                    )
                previous = _pointer(prefix, "previous", required=False)
                completed = subprocess.run(
                    [
                        str(current / "bin/menagerie"),
                        "app-update",
                        "apply",
                        "--state",
                        str(state),
                        "--version",
                        target,
                        "--confirm",
                    ],
                    timeout=480,
                    check=False,
                )
                if completed.returncode:
                    raise UpdateError(
                        "Could not prepare the update. The previous version is still installed."
                    )
                candidate = _pointer(prefix, "current")
                child = None
                try:
                    if (
                        identity(state) != saved_identity
                        or _inventory(state) != inventory
                    ):
                        raise UpdateError(
                            "The registry changed before activating the release."
                        )
                    child, pipe = start(candidate, candidate=True)
                    healthy = _ready(
                        child, args, state, target, saved_identity, inventory
                    )
                    if healthy:
                        # Reporting success is part of committing the switch.
                        record(state, "complete", target)
                except (OSError, ValueError, sqlite3.Error):
                    healthy = False
                if not healthy:
                    if child is not None:
                        stop_candidate(child)
                        pipe.close()
                    with _lock(prefix / ".menagerie-install.lock"):
                        if _pointer(prefix, "current") != candidate:
                            raise UpdateError("App selection changed during recovery.")
                        _swap(prefix, candidate, current, verify=lambda: None)
                        if previous is None:
                            (prefix / "previous").unlink(missing_ok=True)
                        else:
                            temp = prefix / ".restore-previous"
                            temp.unlink(missing_ok=True)
                            temp.symlink_to(previous)
                            temp.replace(prefix / "previous")
                    if (
                        identity(state) != saved_identity
                        or _inventory(state) != inventory
                    ):
                        raise UpdateError(
                            "The catalog changed during startup. The prior application was restored; check the registry backup."
                        )
                    record(
                        state,
                        "rolled_back",
                        target,
                        "The update did not start. Restored the previous version and catalog.",
                    )
                    if stopping:
                        return 0
                    child, pipe = start(current)
                else:
                    current = candidate
                    if stopping:
                        stop_candidate(child)
                        pipe.close()
                        return 0
            except (
                OSError,
                ValueError,
                KeyError,
                TypeError,
                sqlite3.Error,
                subprocess.TimeoutExpired,
            ) as error:
                record(
                    state,
                    "failed",
                    target,
                    str(error)
                    if isinstance(error, UpdateError)
                    else "The update did not finish. Check the Menagerie service log.",
                )
                if stopping:
                    return 0
                child, pipe = start(_pointer(prefix, "current"))
                current = _pointer(prefix, "current")
    finally:
        supervisor_lock.close()
        for sig, handler in original.items():
            signal.signal(sig, handler)


def child_handoff():
    try:
        descriptor = int(os.environ.pop(HANDOFF_FD))
    except (KeyError, ValueError):
        return None
    return socket.socket(fileno=descriptor)
