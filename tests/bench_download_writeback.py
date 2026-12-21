"""Opt-in Linux loopback probe: pytest -qs tests/bench_download_writeback.py."""

import asyncio
import hashlib
import math
import re
import statistics
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx

from controlplane.api import create_app
from controlplane.jobs import Jobs

MIB = 1024**2
SIZE = 96 * MIB
SHA = "a" * 40
BLOCK = bytes(range(256)) * 4096


def counters():
    rows = [line.split() for line in Path("/proc/diskstats").read_text().splitlines()]
    disks = [
        row for row in rows if re.fullmatch(r"nvme\d+n\d+", row[2]) and len(row) >= 20
    ]
    return tuple(sum(int(row[i]) for row in disks) for i in (18, 19))


class Repository(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("Content-Length", str(SIZE))
        self.send_header("X-Repo-Commit", SHA)
        self.send_header("ETag", "e" * 64)
        self.end_headers()

    def do_GET(self):
        if not self.path.endswith(".gguf"):
            self.send_error(404)
            return
        start, end = 0, SIZE - 1
        if "Range" in self.headers:
            start, end = map(int, self.headers["Range"].split("=")[1].split("-"))
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{SIZE}")
        else:
            self.send_response(200)
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        if self.server.first is None:
            self.server.first = time.monotonic()
        try:
            for offset in range(start, end + 1, MIB):
                self.wfile.write(BLOCK[: end + 1 - offset])
                if self.server.cancel and offset >= 4 * MIB:
                    self.server.release.wait(5)
        except (BrokenPipeError, ConnectionResetError):
            pass


async def test_download(tmp_path, monkeypatch):
    app = create_app(tmp_path / "state")
    samples = []
    progress = []
    done = asyncio.Event()
    path = None

    async def download(self, ident, *args, **kwargs):
        nonlocal path

        def report(data):
            progress.append(data["done_bytes"])
            self.progress(ident, "Downloading", data)

        try:
            path = await self.transfer(
                ident,
                "file",
                repo_id="fixture/model",
                filename="weights.gguf",
                revision=SHA,
                cache_dir=str(tmp_path / ident),
                max_file_size=SIZE,
                report=report,
            )
        finally:
            done.set()

    monkeypatch.setattr(Jobs, "download", download)
    with ThreadingHTTPServer(("127.0.0.1", 0), Repository) as server:
        server.release = threading.Event()
        monkeypatch.setenv("HF_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            async with (
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app), base_url="http://testserver"
                ) as client,
                asyncio.timeout(45),
            ):
                headers = {
                    "X-Menagerie-Token": (await client.get("/api/status")).json()[
                        "csrf_token"
                    ]
                }
                for cancel in [False, True]:
                    server.cancel = cancel
                    server.first = None
                    done.clear()
                    progress.clear()
                    samples.clear()
                    path = None
                    count, ms = counters()
                    stale = 0
                    start = time.monotonic()
                    response = await client.post(
                        "/api/downloads",
                        headers=headers,
                        json={
                            "repo": "fixture/model",
                            "filename": "weights.gguf",
                            "revision": SHA,
                        },
                    )
                    ident = response.json()["id"]
                    while not done.is_set():
                        if cancel and progress:
                            stop = time.monotonic()
                            reply = await client.post(
                                f"/api/downloads/{ident}/stop", headers=headers, json={}
                            )
                            assert reply.json()["state"] == "STOPPING"
                            ack = time.monotonic()
                            await done.wait()
                            break
                        t = time.monotonic()
                        status = await client.get("/api/status")
                        if server.first is not None and t >= server.first:
                            samples.append((time.monotonic() - t) * 1000)
                            stale += int("x-menagerie-stale" in status.headers)
                        assert status.status_code == 200
                        await asyncio.sleep(0.01)
                    finish = time.monotonic()
                    while True:
                        job = await asyncio.to_thread(app.state.store.get, "job", ident)
                        if job["state"] not in {"RUNNING", "QUEUED", "STOPPING"}:
                            break
                        await asyncio.sleep(0.01)
                    if cancel:
                        assert job["state"] == "CANCELLED"
                        print(
                            f"stop ack={(ack - stop) * 1000:.2f} ms "
                            f"worker exit={(finish - stop) * 1000:.2f} ms "
                            f"terminal={(time.monotonic() - stop) * 1000:.2f} ms"
                        )
                    else:
                        assert job["state"] == "SUCCEEDED", job.get("error")
                        n, total = counters()
                        p95 = sorted(samples)[math.ceil(0.95 * len(samples)) - 1]
                        print(
                            f"{SIZE / MIB / (finish - start):.2f} MiB/s, "
                            f"from GET={SIZE / MIB / (finish - server.first):.2f} MiB/s, "
                            f"n={len(samples)}, status p50={statistics.median(samples):.2f} ms, "
                            f"p95={p95:.2f} ms, max={max(samples):.2f} ms, stale={stale}, "
                            f"flushes={n - count} total_ms={total - ms}, progress={len(progress)}"
                        )
                        expected = hashlib.sha256()
                        for _ in range(SIZE // MIB):
                            expected.update(BLOCK)
                        with open(path, "rb") as file:
                            assert (
                                hashlib.file_digest(file, "sha256").digest()
                                == expected.digest()
                            )
        finally:
            server.release.set()
            server.shutdown()
            thread.join()
            await app.state.manager.close()
