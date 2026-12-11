"""Download-and-launch entrypoint. No model lifecycle outside the daemon."""

import argparse
import http.client
import json
import os
import subprocess
import sys
import time
import urllib.error
import webbrowser
from pathlib import Path

import psutil

from .cli import Client
from .host import lock_file, state_path


def daemon_command():
    return (
        [sys.executable]
        if getattr(sys, "frozen", False)
        else [sys.executable, "-m", "controlplane.launcher"]
    )


def instance(root):
    """Match process identity AND the process-specific HTTP instance identity."""
    try:
        saved = json.loads((root / "instance.json").read_text(encoding="utf-8"))
        process = psutil.Process(saved["pid"])
        if abs(process.create_time() - saved["pid_started"]) >= 0.01:
            return None
        client = Client(saved["port"], timeout=2)
        status = client.request("/api/status")
        if (
            status.get("instance_id") == saved["instance_id"]
            and Path(status["state_path"]).resolve() == root
        ):
            return client
    except (OSError, ValueError, KeyError, psutil.Error):
        pass
    return None


def run(action="open", state=None, port=8017, gateway_port=8001, browser=True):
    root = state_path(state)
    if action == "stop" and not root.exists():
        return
    root.mkdir(parents=True, exist_ok=True)
    # Serialize open/stop/upgrade actions, including their readiness wait.
    deadline = time.monotonic() + 45
    while True:
        try:
            lock = lock_file(root / "launcher.lock")
            break
        except RuntimeError:
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    "Menagerie is busy starting or stopping; retry shortly"
                ) from None
            time.sleep(0.1)
    try:
        client = instance(root)
        if action == "stop":
            if not client:
                # Refuse to declare stopped if a daemon owns the registry but
                # its endpoint cannot be verified (for example during startup).
                probe = lock_file(root / "daemon.lock")
                probe.close()
                return
            saved = json.loads((root / "instance.json").read_text(encoding="utf-8"))
            try:
                client.request("/api/daemon/shutdown", {})
            except urllib.error.HTTPError:
                raise
            except (OSError, http.client.HTTPException):
                # A Windows socket may close during shutdown before its final
                # acknowledgement. Success still requires verified process exit
                # and release of the state lock below; never kill on this path.
                pass
            try:
                daemon = psutil.Process(saved["pid"])
                if abs(daemon.create_time() - saved["pid_started"]) < 0.01:
                    daemon.wait(timeout=max(1, deadline - time.monotonic()))
            except psutil.NoSuchProcess:
                pass
            while instance(root):
                if time.monotonic() >= deadline:
                    raise RuntimeError(
                        "Menagerie did not finish stopping; application files were not changed"
                    )
                time.sleep(0.2)
            probe = lock_file(root / "daemon.lock")
            probe.close()
            return
        if not client:
            # Do not launch a second daemon while an existing one is starting.
            probe = lock_file(root / "daemon.lock")
            probe.close()
            command = daemon_command()
            log_path = root / "daemon.log"
            if log_path.exists() and log_path.stat().st_size > 4 * 1024**2:
                log_path.replace(root / "daemon.previous.log")
            with log_path.open("a", encoding="utf-8") as log:
                child = subprocess.Popen(
                    command
                    + [
                        "serve",
                        "--state",
                        str(root),
                        "--port",
                        str(port),
                        "--gateway-port",
                        str(gateway_port),
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=log,
                    **(
                        {"creationflags": subprocess.CREATE_NO_WINDOW}
                        if os.name == "nt"
                        else {"start_new_session": True}
                    ),
                )
            while not (client := instance(root)):
                if child.poll() is not None:
                    raise RuntimeError(
                        "Menagerie could not start. Check dashboard/gateway port conflicts and daemon.log in the state directory."
                    )
                if time.monotonic() >= deadline:
                    child.terminate()
                    try:
                        child.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=10)
                    raise RuntimeError(
                        "Menagerie startup timed out; inspect daemon.log before retrying"
                    )
                time.sleep(0.2)
        if browser:
            webbrowser.open(client.base)
        return client.base
    finally:
        lock.close()


def open_shared_link(uri, state=None, port=8017, gateway_port=8001, browser=True):
    from .share_handler import destination, open_link

    # Reject malformed or unsupported input before touching the daemon or state.
    destination(uri, "http://127.0.0.1")
    local = run("open", state, port, gateway_port, browser=False)
    if browser:
        open_link(uri, local)
    return destination(uri, local)


def main():
    parser = argparse.ArgumentParser(description="Open or stop Menagerie")
    argv = sys.argv[1:]
    # The shell-dispatched URI is data, never launcher flags. Native smoke
    # tests can suppress the browser before the protocol action only.
    no_browser = argv[:1] == ["--no-browser"]
    link_argv = argv[1:] if no_browser else argv
    if link_argv[:1] == ["open-link"]:
        if len(link_argv) != 3 or link_argv[1] != "--" or not link_argv[2]:
            parser.error("expected open-link -- <Menagerie share link>")
        args = argparse.Namespace(
            action="open-link",
            uri=link_argv[2],
            state=None,
            port=8017,
            gateway_port=8001,
            no_browser=no_browser,
        )
    else:
        parser.add_argument(
            "action", nargs="?", choices=("open", "stop", "serve"), default="open"
        )
        parser.add_argument("--state")
        parser.add_argument("--port", type=int, default=8017)
        parser.add_argument("--gateway-port", type=int, default=8001)
        parser.add_argument(
            "--dashboard-address", default=os.environ.get("MENAGERIE_DASHBOARD_ADDRESS")
        )
        parser.add_argument("--no-browser", action="store_true")
        args = parser.parse_args(argv)
    if args.action == "serve":
        from .cli import main as cli

        sys.argv = [
            sys.argv[0],
            "serve",
            "--state",
            str(state_path(args.state)),
            "--port",
            str(args.port),
            "--gateway-port",
            str(args.gateway_port),
        ]
        if args.dashboard_address:
            sys.argv.extend(["--dashboard-address", args.dashboard_address])
        raise SystemExit(cli())
    try:
        if args.action == "open-link":
            open_shared_link(
                args.uri, args.state, args.port, args.gateway_port, not args.no_browser
            )
        else:
            run(
                args.action,
                args.state,
                args.port,
                args.gateway_port,
                not args.no_browser,
            )
    except Exception as exc:
        if os.name == "nt" and not args.no_browser:
            import ctypes

            ctypes.windll.user32.MessageBoxW(None, str(exc), "Menagerie", 0x10)
        else:
            print(str(exc), file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
