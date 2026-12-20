import argparse
import asyncio
import logging
import os
import secrets
import socket
import sys

import psutil
import uvicorn

from .api import create_app
from .host import state_path
from .system_operations import SystemLog
from .update_supervisor import BOOT_CHECK, child_handoff


async def serve(args):
    if not all(1 <= p <= 65535 for p in (args.port, args.gateway_port)):
        raise ValueError("Ports must be 1..65535")
    os.umask(0o077)
    handoff = child_handoff()
    if handoff is None and sys.platform == "win32" and getattr(sys, "frozen", False):
        from .windows_update_handoff import WindowsHandoff

        handoff = WindowsHandoff(state_path(args.state), args.dashboard_address)
    boot_check = os.environ.pop(BOOT_CHECK, None) == "1"
    system_log = SystemLog()
    app_logger = logging.getLogger("menagerie")
    old_level = app_logger.level
    app_logger.setLevel(logging.INFO)
    app_logger.addHandler(system_log)
    sockets = []
    # Keep existing local listeners; optionally add a dashboard-only LAN socket.
    listeners = [
        ("127.0.0.1", port) for port in dict.fromkeys((args.port, args.gateway_port))
    ]
    if args.dashboard_address:
        import ipaddress

        address = ipaddress.IPv4Address(args.dashboard_address)
        if not address.is_private or address.is_loopback or address.is_unspecified:
            raise ValueError(
                "Dashboard address must be a specific private LAN IPv4 address"
            )
        listeners.append((str(address), args.port))
    try:
        for address, port in listeners:
            sock = socket.socket()
            sockets.append(sock)
            if os.name == "nt":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((address, port))
            sock.listen(128)

        # Keep the listening sockets reserved while replacing the entire
        # application lifespan. Requests accepted after startup reach only the
        # replacement app; the update handoff stays attached to the launcher.
        while True:
            app = create_app(
                args.state,
                dashboard_address=args.dashboard_address,
                gateway_port=args.gateway_port,
                handoff=handoff,
                boot_check=boot_check,
            )
            app.state.instance_metadata = {
                "pid": os.getpid(),
                "pid_started": psutil.Process().create_time(),
                "instance_id": secrets.token_urlsafe(32),
                "port": args.port,
                "gateway_port": args.gateway_port,
            }
            app.state.system_log = system_log
            restart_requested = False
            interrupted = False

            class Server(uvicorn.Server):
                def handle_exit(self, sig, frame):
                    nonlocal interrupted
                    interrupted = True
                    app.state.manager.stopping = True
                    super().handle_exit(sig, frame)

            server = Server(
                uvicorn.Config(
                    app,
                    log_level="info",
                    access_log=False,
                    timeout_graceful_shutdown=30,
                )
            )

            def request_restart():
                nonlocal restart_requested
                restart_requested = True
                server.should_exit = True

            app.state.request_restart = request_restart
            app.state.request_shutdown = lambda: setattr(server, "should_exit", True)
            server_logger = logging.getLogger("uvicorn.error")
            server_logger.addHandler(system_log)
            copies = []
            try:
                for sock in sockets:
                    copies.append(sock.dup())
                await server.serve(sockets=copies)
            finally:
                server_logger.removeHandler(system_log)
                for duplicate in copies:
                    duplicate.close()
            if not restart_requested or interrupted:
                break
            if server.lifespan.shutdown_failed:
                raise RuntimeError("Graceful restart stopped because shutdown failed")
            boot_check = False
    finally:
        app_logger.removeHandler(system_log)
        app_logger.setLevel(old_level)
        if handoff is not None:
            handoff.close()
        for sock in sockets:
            sock.close()


def main():
    parser = argparse.ArgumentParser(
        description="Menagerie local inference control plane"
    )
    parser.add_argument("--state")
    parser.add_argument("--port", type=int, default=8017)
    parser.add_argument("--gateway-port", type=int, default=8001)
    parser.add_argument(
        "--dashboard-address",
        default=os.environ.get("MENAGERIE_DASHBOARD_ADDRESS"),
        help="Additional private LAN IPv4 dashboard listener (inference remains loopback-only)",
    )
    asyncio.run(serve(parser.parse_args()))


if __name__ == "__main__":
    main()
