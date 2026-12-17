"""Small HTTP/1.1 TLS-termination profile, entirely on ephemeral loopback.

The byte relay is a test fixture, not a hardened deployable proxy. The ASGI
endpoint invokes only the synthetic owner. No installed proxy is contacted.
"""

import asyncio
import contextlib
import select
import shutil
import socket
import socketserver
import ssl
import subprocess
import threading
from contextlib import contextmanager

import uvicorn

from .codec import ProtocolError, canonical, decode

AUTHORIZATION = b"Bearer synthetic-fixture"
EXCHANGE = "/node-protocol/v1/exchange"
STREAM = "/node-protocol/v1/stream"


def tls_contexts(root):
    executable = shutil.which("openssl")
    if not executable:
        return None
    key, certificate = root / "key.pem", root / "certificate.pem"
    subprocess.run(
        [
            executable,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            str(key),
            "-out",
            str(certificate),
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
        timeout=15,
    )
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.minimum_version = ssl.TLSVersion.TLSv1_2
    server.load_cert_chain(certificate, key)
    server.set_alpn_protocols(["http/1.1"])
    client = ssl.create_default_context(cafile=str(certificate))
    client.set_alpn_protocols(["http/1.1"])
    return server, client


class Backend:
    def __init__(self, node):
        self.node = node

    def exchange(self, data):
        message = None
        try:
            message = decode(data)
            result = self.node.dispatch("fleet", message)
        except ProtocolError as exc:
            result = {
                "type": "error",
                "code": exc.code,
                "correlation_id": message.get("correlation_id", "negotiation")
                if message
                else "invalid",
            }
        return canonical(result)

    async def __call__(self, scope, receive, send):
        authorized = dict(scope["headers"]).get(b"authorization") == AUTHORIZATION
        if scope["type"] == "http":
            data = bytearray()
            status = 200
            if not authorized:
                status, body = 403, b"denied"
            elif scope["path"] != EXCHANGE:
                status, body = 404, b"not found"
            else:
                while True:
                    event = await receive()
                    if event["type"] == "http.disconnect":
                        return
                    data.extend(event.get("body", b""))
                    if len(data) > 65536:
                        status, body = 413, b"too large"
                        break
                    if not event.get("more_body"):
                        body = await asyncio.to_thread(self.exchange, bytes(data))
                        break
            await send(
                {
                    "type": "http.response.start",
                    "status": status,
                    "headers": [(b"content-length", str(len(body)).encode())],
                }
            )
            await send({"type": "http.response.body", "body": body})
        elif scope["type"] == "websocket":
            event = await receive()
            if not authorized or scope["path"] != STREAM:
                await send({"type": "websocket.close", "code": 1008})
                return
            await send({"type": "websocket.accept"})
            cursors = {}
            while True:
                event = await receive()
                if event["type"] == "websocket.disconnect":
                    return
                data = event.get("bytes")
                if data is None:
                    data = event.get("text", "").encode("utf-8")
                response = await asyncio.to_thread(self.exchange, data)
                await send({"type": "websocket.send", "bytes": response})
                result = decode(response)
                if result["type"] == "result":
                    operation_id = result["operation_id"]
                    job = self.node.state["jobs"][operation_id]
                    if job["operation"]["kind"] == "serve":
                        if result["state"] == "running" and operation_id not in cursors:
                            cursors[operation_id] = 1
                            frame = self.node.stream(operation_id, 0)
                        elif result["state"] in {
                            "failed",
                            "cancelled",
                            "succeeded",
                            "uncertain",
                        }:
                            frame = self.node.stream(
                                operation_id, cursors.pop(operation_id, 0)
                            )
                        else:
                            continue
                        await send(
                            {"type": "websocket.send", "bytes": canonical(frame)}
                        )


class ReadyServer(uvicorn.Server):
    def __init__(self, app):
        super().__init__(
            uvicorn.Config(
                app,
                lifespan="off",
                log_config=None,
                access_log=False,
                ws="websockets-sansio",
                ws_max_size=65536,
                ws_max_queue=32,
                proxy_headers=False,
                timeout_graceful_shutdown=5,
            )
        )
        self.ready = threading.Event()

    async def startup(self, sockets=None):
        await super().startup(sockets=sockets)
        self.ready.set()


class TLSProxy(socketserver.ThreadingTCPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, context, backend_port):
        self.context = context
        self.backend_port = backend_port
        self.stopping = threading.Event()
        self.connections = set()
        self.connections_lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), Relay)

    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(30)
        try:
            return self.context.wrap_socket(connection, server_side=True), address
        except (OSError, ssl.SSLError):
            connection.close()
            raise OSError("fixture TLS handshake failed") from None

    def handle_error(self, request, client_address):
        # Expected negative TLS and disconnect probes must not print raw traces.
        pass


class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        server = self.server
        with server.connections_lock:
            server.connections.add(self.request)
        try:
            with socket.create_connection(
                ("127.0.0.1", server.backend_port), timeout=30
            ) as upstream:
                peers = {self.request: upstream, upstream: self.request}
                while not server.stopping.is_set():
                    readable, _, _ = select.select(list(peers), [], [], 0.1)
                    if self.request.pending() and self.request not in readable:
                        readable.append(self.request)
                    for source in readable:
                        data = source.recv(65536)
                        if not data:
                            return
                        peers[source].sendall(data)
        except (OSError, ssl.SSLError):
            return
        finally:
            with server.connections_lock:
                server.connections.discard(self.request)


@contextmanager
def proxy_profile(node, server_context):
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    backend = ReadyServer(Backend(node))
    thread = threading.Thread(
        target=backend.run, kwargs={"sockets": [listener]}, daemon=True
    )
    thread.start()
    proxy = None
    proxy_thread = None
    try:
        if not backend.ready.wait(5):
            raise RuntimeError("fixture backend did not start")
        proxy = TLSProxy(server_context, listener.getsockname()[1])
        proxy_thread = threading.Thread(
            target=proxy.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        proxy_thread.start()
        yield proxy.server_address[1]
    finally:
        if proxy:
            proxy.stopping.set()
            proxy.shutdown()
            with proxy.connections_lock:
                for connection in proxy.connections:
                    with contextlib.suppress(OSError):
                        connection.shutdown(socket.SHUT_RDWR)
            proxy.server_close()
        if proxy_thread:
            proxy_thread.join(timeout=5)
            assert not proxy_thread.is_alive()
        backend.should_exit = True
        thread.join(timeout=30)
        listener.close()
        assert not thread.is_alive()


def grpc_h2_probe(port, client_context):
    """Native gRPC cannot send even its preface without an HTTP/2 TLS channel."""
    client_context.set_alpn_protocols(["h2"])
    with socket.create_connection(("127.0.0.1", port), timeout=3) as raw:
        with client_context.wrap_socket(raw, server_hostname="localhost") as channel:
            if channel.selected_alpn_protocol() != "h2":
                raise ProtocolError("incompatible")
