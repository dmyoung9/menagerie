"""Conformance harness: fake model source with controllable latency and errors."""

import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable


class FakeModelSource:
    """Serve synthetic model files through a local HTTP server."""

    def __init__(self, clock=None, slow_factor=1.0, fail_after_bytes=None,
                 drop_connections=0):
        self._clock = clock or time.monotonic
        self._slow_factor = slow_factor
        self._fail_after_bytes = fail_after_bytes
        self._drop_connections = drop_connections
        self._bytes_served = 0
        self._bytes_dropped = 0
        self._server = None
        self._server_url = None

    def start(self, root):
        source = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                path = self.path.lstrip("/")
                file_path = root / path
                if not file_path.exists():
                    self.send_response(404)
                    self.end_headers()
                    return
                file_size = file_path.stat().st_size
                if source._drop_remaining > 0:
                    with source._lock:
                        source._drop_remaining -= 1
                        drop_now = True
                else:
                    drop_now = False
                if drop_now:
                    self.close_connection = True
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(file_size))
                self.end_headers()
                chunk_size = 4096
                with open(file_path, "rb") as f:
                    while True:
                        chunk = f.read(chunk_size)
                        if not chunk:
                            break
                        if source._slow_factor > 1.0:
                            time.sleep(chunk_size / 1024 * source._slow_factor / 100)
                        with source._lock:
                            source._bytes_in_flight += len(chunk)
                            exceeded = (
                                source._fail_after_bytes is not None
                                and source._bytes_served + len(chunk)
                                    > source._fail_after_bytes
                            )
                            if exceeded:
                                source._bytes_dropped += len(chunk)
                        if exceeded:
                            self.close_connection = True
                            return
                        self.wfile.write(chunk)
                        with source._lock:
                            source._bytes_served += len(chunk)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = self._server.server_address[1]
        self._server_url = f"http://127.0.0.1:{port}"
        self._bytes_served = 0
        self._bytes_dropped = 0
        self._bytes_in_flight = 0
        self._drop_remaining = self._drop_connections
        self._lock = threading.Lock()
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        return self._server_url

    def stop(self):
        if self._server:
            self._server.shutdown()

    @property
    def url(self):
        return self._server_url

    @property
    def bytes_served(self):
        return self._bytes_served

    @property
    def bytes_dropped(self):
        return self._bytes_dropped


def create_fake_model_source(root, clock=None, slow_factor=1.0,
                             fail_after_bytes=None, drop_connections=0):
    source = FakeModelSource(
        clock=clock, slow_factor=slow_factor,
        fail_after_bytes=fail_after_bytes, drop_connections=drop_connections)
    url = source.start(root)
    return source, url
