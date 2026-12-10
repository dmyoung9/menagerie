"""Start the update helper before allowing the native daemon to stop."""

import asyncio
import json
import os
import queue
import shutil
import subprocess
import threading

from .app_update_install import UpdateError
from .windows_update import checked_path, installed_root, recovery_paths, validate_state

HELPER = "menagerie-update-helper.exe"


class WindowsHandoff:
    def __init__(self, state, dashboard_address):
        self.state = state
        self.dashboard_address = dashboard_address

    def supports_update(self):
        try:
            root = installed_root()
            checked_path(root / HELPER, directory=False)
            return not any(p.exists() or p.is_symlink() for p in recovery_paths(root))
        except (OSError, UpdateError):
            return False

    async def send_native(self, version, identity):
        await asyncio.to_thread(self._send, version, identity)

    def _send(self, version, identity):
        root = installed_root()
        if validate_state(root, self.state) != identity:
            raise UpdateError(
                "The saved registry was changed. No update was installed."
            )
        stage = checked_path(self.state / "app-updates" / version, directory=True)
        helper = checked_path(root / HELPER, directory=False)
        destination = stage / HELPER
        with helper.open("rb") as source, destination.open("xb") as output:
            shutil.copyfileobj(source, output, length=256 * 1024)
        metadata = json.loads(
            (self.state / "instance.json").read_text(encoding="utf-8")
        )
        if metadata["pid"] != os.getpid():
            raise UpdateError("The running Menagerie instance changed.")
        plan = {
            "version": version,
            "identity": identity,
            "state": str(self.state),
            "app": str(root),
            "pid": os.getpid(),
            "instance_id": metadata["instance_id"],
            "dashboard_address": self.dashboard_address,
        }
        env = os.environ.copy()
        env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
        child = subprocess.Popen(
            [str(destination)],
            cwd=stage,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
            env=env,
            creationflags=subprocess.CREATE_NO_WINDOW
            | subprocess.CREATE_NEW_PROCESS_GROUP,
        )
        handed_off = False
        try:
            assert child.stdin is not None
            assert child.stdout is not None
            child.stdin.write(json.dumps(plan) + "\n")
            child.stdin.flush()
            # A stalled verifier or frozen bootstrap must never stop the daemon.
            ready = queue.Queue(maxsize=1)

            def wait_for_helper():
                try:
                    ready.put(child.stdout.readline(20).strip())
                except OSError:
                    ready.put("")

            threading.Thread(target=wait_for_helper, daemon=True).start()
            try:
                accepted = ready.get(timeout=65)
            except queue.Empty:
                accepted = ""
            if accepted != "ready":
                raise UpdateError(
                    "Windows setup was not ready. No update was installed."
                )
            child.stdin.write("start\n")
            child.stdin.flush()
            handed_off = True
        finally:
            if child.stdin is not None:
                child.stdin.close()
            if not handed_off and child.poll() is None:
                child.terminate()
            if handed_off and child.stdout is not None:
                child.stdout.close()

    def close(self):
        # The helper owns setup and recovery after the daemon exits.
        return None
