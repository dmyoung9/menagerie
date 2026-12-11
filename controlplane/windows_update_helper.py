"""Run a verified native setup beyond the lifetime of the old server."""

import argparse
import contextlib
import ctypes
import http.client
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import psutil

from .app_update_install import (
    UpdateError,
    _asset_limits,
    _manifest_digests,
    _verify_provenance,
    _verify_windows_files,
    require_upgrade,
)
from .host import lock_file
from .launcher import instance
from .update_supervisor import BOOT_CHECK, _inventory, _ready, record
from .version import VERSION
from .windows_update import (
    checked_path,
    recovery_paths,
    registered_location,
    replace_application,
    setup_command,
    validate_state,
)


def _wait_for_exit(pid, started):
    try:
        process = psutil.Process(pid)
        if abs(process.create_time() - started) < 0.01:
            process.wait(timeout=75)
    except psutil.NoSuchProcess:
        return


def _windows_child_env():
    env = os.environ.copy()
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    env[BOOT_CHECK] = "1"
    return env


def _launch(app, args, state):
    command = [
        str(checked_path(app / "Menagerie.exe", directory=False)),
        "serve",
        "--state",
        str(state),
        "--port",
        str(args.port),
        "--gateway-port",
        str(args.gateway_port),
    ]
    if args.dashboard_address:
        command.extend(["--dashboard-address", args.dashboard_address])
    child = subprocess.Popen(
        command,
        cwd=app,
        env=_windows_child_env(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    return child


def _stop_candidate(state, child):
    if child is None or child.poll() is not None:
        try:
            with lock_file(state / "daemon.lock"):
                return True
        except RuntimeError:
            return False
    client = instance(state)
    if not client:
        return False
    try:
        saved = json.loads((state / "instance.json").read_text(encoding="utf-8"))
        if saved["pid"] != child.pid:
            return False
        # A graceful exit may close the response pipe before the acknowledgement.
        with contextlib.suppress(OSError, http.client.HTTPException):
            client.request("/api/daemon/shutdown", {})
        child.wait(timeout=45)
        with lock_file(state / "daemon.lock"):
            return True
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired):
        return False


def _restart_original_if_unchanged(app, args, state, original_identity):
    try:
        if validate_state(app, state) != original_identity:
            return
        with lock_file(state / "daemon.lock"):
            stamp = json.loads((app / "build.json").read_text(encoding="utf-8"))
            if stamp.get("version") != VERSION:
                return
        _launch(app, args, state)
    except (OSError, ValueError, RuntimeError):
        # Preserve the original installation and surface the primary error.
        return


def apply(plan, channel):
    version = plan["version"]
    require_upgrade(version)
    state = checked_path(Path(plan["state"]), directory=True)
    app = checked_path(registered_location(), directory=True)
    if Path(plan["app"]) != app:
        raise UpdateError("The Windows installation changed before updating.")
    directory = checked_path(state / "app-updates" / version, directory=True)
    verifier = str(checked_path(app / "gh.exe", directory=False))
    if any(p.exists() or p.is_symlink() for p in recovery_paths(app)):
        raise UpdateError("A previous Windows update needs recovery first.")
    trusted_identity = validate_state(app, state)
    if trusted_identity != plan["identity"]:
        raise UpdateError("The saved Windows registry changed before updating.")
    limits = _asset_limits(version, "native-windows")
    _verify_provenance(directory, version, executable=verifier)
    expected = _manifest_digests(directory, version, install_method="native-windows")
    _verify_windows_files(directory, expected, limits)
    setup = directory / next(iter(limits))
    install = setup_command(app, setup, version)
    if shutil.disk_usage(app.parent).free < max(
        512 * 1024**2, 4 * setup.stat().st_size
    ):
        raise UpdateError("Not enough disk space on the Windows application drive.")
    current = instance(state)
    metadata = json.loads((state / "instance.json").read_text(encoding="utf-8"))
    if (
        not current
        or metadata["pid"] != plan["pid"]
        or metadata["instance_id"] != plan["instance_id"]
    ):
        raise UpdateError("The running Windows instance changed before updating.")

    args = SimpleNamespace(
        port=metadata["port"],
        gateway_port=metadata["gateway_port"],
        dashboard_address=plan["dashboard_address"],
    )
    with lock_file(state / "launcher.lock"):
        # Shutdown is allowed only after the independent process has verified setup.
        print("ready", flush=True)
        if channel.readline(20).strip() != "start":
            return
        _wait_for_exit(metadata["pid"], metadata["pid_started"])
        # If there is no change to the original app, a preflight or setup
        # failure can restart it without exposing a different state directory.
        try:
            with lock_file(state / "daemon.lock"):
                if validate_state(app, state) != trusted_identity:
                    raise UpdateError(
                        "The saved Windows registry changed before setup."
                    )
                saved_data = _inventory(state)
                _verify_windows_files(directory, expected, limits)
        except (OSError, ValueError, RuntimeError):
            _restart_original_if_unchanged(app, args, state, trusted_identity)
            raise
        child = None

        def run_setup():
            _verify_windows_files(directory, expected, limits)
            code = subprocess.run(install, cwd=directory, check=False).returncode
            if code:
                raise UpdateError("Windows setup did not finish.")

        def health_probe():
            nonlocal child
            child = _launch(app, args, state)
            if not _ready(child, args, state, version, trusted_identity, saved_data):
                raise UpdateError(
                    "The updated app could not verify its saved data and gateway."
                )

        try:
            success = replace_application(
                app, run_setup, health_probe, lambda: _stop_candidate(state, child)
            )
        except (OSError, ValueError, RuntimeError):
            if child is None and not any(p.exists() for p in recovery_paths(app)):
                _restart_original_if_unchanged(app, args, state, trusted_identity)
            raise
        if success:
            backup, _ = recovery_paths(app)
            # Keep prior binaries available; name includes current version so future
            # upgrade attempts do not mistake a successful retained backup for a crash.
            backup.rename(backup.with_name(backup.name + "-" + VERSION))
            record(state, "complete", version)
        else:
            old = _launch(app, args, state)
            if not _ready(old, args, state, VERSION, trusted_identity, saved_data):
                raise UpdateError("Previous application restored; restart it manually.")
            _, incomplete = recovery_paths(app)
            if incomplete.exists():
                incomplete.rename(incomplete.with_name(incomplete.name + "-" + version))
            record(state, "rolled_back", version, "The previous version is running.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    if sys.platform != "win32" or not getattr(sys, "frozen", False):
        return 1
    # Do not inherit the one-file runtime's DLL search override into Setup.
    ctypes.windll.kernel32.SetDllDirectoryW(None)
    plan = None
    try:
        plan = json.loads(sys.stdin.readline(16384))
        apply(plan, sys.stdin)
        return 0
    except (
        OSError,
        ValueError,
        RuntimeError,
        KeyError,
        TypeError,
        psutil.Error,
    ) as error:
        if isinstance(plan, dict) and plan.get("state") and plan.get("version"):
            with contextlib.suppress(OSError, ValueError):
                record(
                    Path(plan["state"]),
                    "failed",
                    plan["version"],
                    str(error)
                    if isinstance(error, UpdateError)
                    else "The Windows update could not finish.",
                )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
