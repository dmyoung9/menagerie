"""Conformance harness: stalled stream and disconnect controls."""

import asyncio
import json
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class StalledStreamServer:
    """An HTTP server that can stall streams, disconnect mid-stream, or
    respond with controlled delays for testing cancellation and resilience.
    """

    def __init__(
        self, clock=None, stall_after_tokens=0, drop_connections=0, initial_delay_ms=0
    ):
        self._clock = clock or time.monotonic
        self._stall_after_tokens = stall_after_tokens
        self._drop_connections = drop_connections
        self._initial_delay_ms = initial_delay_ms
        self._server = None
        self._tokens_sent = 0
        self._server_url = None

    @contextmanager
    def serve(self, host="127.0.0.1"):
        self._tokens_sent = 0
        server = ThreadingHTTPServer((host, 0), self._handler_factory())
        port = server.server_address[1]
        self._server = server
        self._server_url = f"http://{host}:{port}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield self._server_url
        finally:
            server.shutdown()

    def _handler_factory(self):
        source = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if source._initial_delay_ms > 0:
                    time.sleep(source._initial_delay_ms / 1000)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for i in range(source._stall_after_tokens):
                    self.wfile.write(
                        b'data:{"choices":[{"delta":{"content":"word"}}]}\n\n'
                    )
                    self.wfile.flush()
                    source._tokens_sent += 1
                    if (
                        source._stall_after_tokens
                        and i >= source._stall_after_tokens - 1
                    ):
                        time.sleep(3600)
                if source._drop_connections > 0:
                    self.close_connection = True
                    return
                self.wfile.write(
                    b'data:{"usage":{"prompt_tokens":5,"completion_tokens":8},'
                    b'"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
                    b"data: [DONE]\n\n"
                )

        return Handler

    @property
    def tokens_sent(self):
        return self._tokens_sent

    @property
    def url(self):
        return self._server_url


class AsyncStalledStream:
    """Async context manager that yields a stalled async generator."""

    def __init__(self, stall_after_tokens=0, clock=None):
        self._stall_after_tokens = stall_after_tokens
        self._clock = clock or time.monotonic
        self._tokens_sent = 0

    async def __aenter__(self):
        async def stream():
            for i in range(self._stall_after_tokens):
                yield {"choices": [{"delta": {"content": "word"}}]}
                self._tokens_sent += 1
                await asyncio.sleep(0.001)
            await asyncio.Event().wait()

        self._stream = stream()
        return self._stream

    async def __aexit__(self, exc_type, exc, tb):
        pass


class DisconnectionSimulator:
    """Simulate connection drops mid-stream for testing resilience."""

    def __init__(self, clock=None):
        self._clock = clock or time.monotonic
        self._drop_count = 0
        self._bytes_before_drop = 0
        self._lock = threading.Lock()

    @contextmanager
    def simulate(self, total_bytes, drop_at_byte):
        with self._lock:
            self._drop_count += 1
            self._bytes_before_drop = drop_at_byte
        yield self

    @property
    def drops(self):
        return self._drop_count


def stalled_stream_server(
    clock=None, stall_after_tokens=0, drop_connections=0, initial_delay_ms=0
):
    return StalledStreamServer(
        clock=clock,
        stall_after_tokens=stall_after_tokens,
        drop_connections=drop_connections,
        initial_delay_ms=initial_delay_ms,
    )
