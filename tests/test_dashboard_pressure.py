import asyncio
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import psutil
import pytest

from controlplane import download_worker
from controlplane.api import create_app
from controlplane.jobs import Jobs

SHA = "a" * 40


async def test_cached_reads_and_cancel_stay_responsive_during_storage_wait(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)
    store = app.state.store
    release = threading.Event()
    entered = threading.Event()
    working = asyncio.Event()
    stopped = asyncio.Event()

    async def download(_self, *_args, **_kwargs):
        working.set()
        try:
            await asyncio.sleep(10)
        finally:
            stopped.set()

    monkeypatch.setattr(Jobs, "download", download)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        headers = {
            "X-Menagerie-Token": (await client.get("/api/status")).json()["csrf_token"]
        }
        assert (await client.get("/api/registry/models")).json() == []
        started = await client.post(
            "/api/downloads",
            headers=headers,
            json={"repo": "fixture/model", "filename": "model.gguf", "revision": SHA},
        )
        ident = started.json()["id"]
        await asyncio.wait_for(working.wait(), 2)
        await client.get("/api/registry/jobs")
        original = store.list
        count = 0

        def blocked(kind, *args, **kwargs):
            nonlocal count
            if kind in {"artifact", "deployment_set", "job"}:
                if kind == "artifact":
                    count += 1
                entered.set()
                release.wait(timeout=2)
            return original(kind, *args, **kwargs)

        monkeypatch.setattr(store, "list", blocked)
        try:
            started = time.monotonic()
            replies = await asyncio.gather(
                client.get("/api/status"),
                client.get("/api/registry/jobs"),
                *(client.get("/api/registry/models") for _ in range(6)),
            )
            assert time.monotonic() - started < 0.75
            assert entered.is_set() and count == 1
            assert all(
                reply.headers.get("X-Menagerie-Stale") == "1" for reply in replies
            )
            assert replies[0].json()["host"]["stale"]
            cancelled = await asyncio.wait_for(
                client.post(f"/api/downloads/{ident}/stop", headers=headers, json={}),
                0.5,
            )
            assert cancelled.json()["state"] == "STOPPING"
            await asyncio.wait_for(stopped.wait(), 0.5)
            snapshot = await client.get("/api/registry/jobs")
            assert snapshot.json()[0]["state"] in {"STOPPING", "CANCELLED"}
        finally:
            release.set()
            async with asyncio.timeout(3):
                while store.get("job", ident)["state"] not in {"CANCELLED", "FAILED"}:
                    await asyncio.sleep(0.02)
            await app.state.manager.close()
        assert store.get("job", ident)["state"] == "CANCELLED"


def write_until_stopped(pipe, _method, options):
    marker = Path(options["filename"])
    with marker.open("wb", buffering=0) as f:
        pipe.send(("progress", {"pid": os.getpid()}))
        while True:
            f.write(b"cached bytes")
            time.sleep(0.03)


def test_pacer_keeps_moving_under_sustained_pressure_and_recovers():
    clock = total = 0
    pressure = 0.5
    slept = []

    def sleep(seconds):
        nonlocal clock, total
        slept.append(seconds)
        clock += seconds
        total += seconds * pressure * 1_000_000

    pacer = download_worker._DownloadPacer(lambda: total, lambda: clock, sleep)
    for _ in range(192):
        pacer.consume(download_worker.WRITE_CHUNK)
    assert pacer.rate == download_worker.MIB
    assert all(0 < seconds <= 0.25 for seconds in slept)

    pressure = 0
    for _ in range(192):
        pacer.consume(download_worker.WRITE_CHUNK)
    assert pacer.rate > download_worker.MIB
    assert max(slept) == 0.25


async def test_manual_cancel_reaps_worker_and_keeps_partial(tmp_path):
    observed = []
    partial = tmp_path / "partial"
    started = asyncio.Event()

    def progress(value):
        observed.append(value["pid"])
        started.set()

    task = asyncio.create_task(
        download_worker.run_transfer(
            "file", {"filename": str(partial)}, progress, target=write_until_stopped
        )
    )
    try:
        await asyncio.wait_for(started.wait(), 5)
        async with asyncio.timeout(2):
            while not partial.stat().st_size:
                await asyncio.sleep(0.02)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
    assert observed and not psutil.pid_exists(observed[0])
    assert partial.stat().st_size > 0


def download_under_pressure(pipe, method, options):
    # A spawn-safe fixture: model writes remain on a tiny loopback response,
    # while the child sees persistent simulated storage pressure.
    origin = time.monotonic()
    download_worker._io_full_total = lambda: int((time.monotonic() - origin) * 500000)
    download_worker._download_child(pipe, method, options)


def download_direct_under_pressure(pipe, method, options):
    download_worker.DIRECT_MIN_FILE = 0
    download_under_pressure(pipe, method, options)


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux pacing")
@pytest.mark.parametrize(
    "target", [download_under_pressure, download_direct_under_pressure]
)
async def test_paced_worker_finishes_under_pressure_and_recovers_stream(
    tmp_path, monkeypatch, target
):
    payload = b"safe synthetic content" * 120_000
    etag = "e" * 64
    prefix = 2 * download_worker.WRITE_CHUNK
    ranges = []

    class Repository(BaseHTTPRequestHandler):
        def do_HEAD(self):
            assert self.path == f"/fixture/model/resolve/{SHA}/weights.gguf"
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("X-Repo-Commit", SHA)
            self.send_header("ETag", etag)
            self.end_headers()

        def do_GET(self):
            if self.path == "/api/agent-harnesses":
                self.send_error(404)
                return
            range_header = self.headers.get("Range")
            ranges.append(range_header)
            full_range = f"bytes=0-{len(payload) - 1}"
            if range_header is None or range_header == full_range:
                self.send_response(200 if range_header is None else 206)
                self.send_header("Content-Length", str(len(payload)))
                if range_header == full_range:
                    self.send_header(
                        "Content-Range", f"bytes 0-{len(payload) - 1}/{len(payload)}"
                    )
                self.end_headers()
                self.wfile.write(payload[:prefix])
                self.close_connection = True
                return
            self.send_response(206)
            self.send_header("Content-Length", str(len(payload) - prefix))
            self.send_header(
                "Content-Range", f"bytes {prefix}-{len(payload) - 1}/{len(payload)}"
            )
            self.end_headers()
            self.wfile.write(payload[prefix:])

    cache = tmp_path / "hub"
    progress = []
    with ThreadingHTTPServer(("127.0.0.1", 0), Repository) as server:
        monkeypatch.setenv("HF_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            path = await asyncio.wait_for(
                download_worker.run_transfer(
                    "file",
                    {
                        "repo_id": "fixture/model",
                        "filename": "weights.gguf",
                        "revision": SHA,
                        "cache_dir": str(cache),
                        "_menagerie_max_file_size": len(payload),
                    },
                    progress.append,
                    target=target,
                ),
                timeout=20,
            )
        finally:
            server.shutdown()
            thread.join()
    start = None
    if target is download_direct_under_pressure:
        import shutil

        if shutil.which("curl"):
            start = f"bytes=0-{len(payload) - 1}"
    assert ranges == [start, f"bytes={prefix}-"]
    assert Path(path).read_bytes() == payload
    assert progress and progress[0]["done_bytes"] == download_worker.WRITE_CHUNK
    assert not list(cache.rglob("*.incomplete"))


def test_pacer_recovers_while_short_background_stalls_continue():
    clock = total = 0.0
    spikes = 0

    def sleep(seconds):
        nonlocal clock, total, spikes
        clock += seconds
        if clock < 7:
            total += seconds * 450_000
        elif int(clock / 2) > int((clock - seconds) / 2):
            # A brief 30ms full stall every 2 seconds: 1.5% on average, but
            # always interrupts the old "3 consecutive quiet seconds" timer.
            total += 30_000
            spikes += 1

    pacer = download_worker._DownloadPacer(lambda: total, lambda: clock, sleep)
    while clock < 7:
        pacer.consume(download_worker.WRITE_CHUNK)
    assert pacer.rate == download_worker.MIB
    sent = 0
    while clock < 29:
        pacer.consume(download_worker.WRITE_CHUNK)
        sent += download_worker.WRITE_CHUNK
    assert spikes >= 10
    assert pacer.rate >= 4 * download_worker.MIB
    assert sent >= 40 * download_worker.MIB


@pytest.mark.parametrize("phase", ["queue", "verify", "register"])
async def test_one_downloads_storage_cannot_block_another_downloads_cancel(
    tmp_path, monkeypatch, phase
):
    app = create_app(tmp_path / "state")
    store = app.state.store
    original_put = store.put
    release = threading.Event()
    entered = threading.Event()
    active = asyncio.Event()
    stopped = asyncio.Event()
    weight = tmp_path / "weight.gguf"
    weight.write_bytes(b"test weight")

    def block():
        entered.set()
        release.wait(timeout=1.5)

    def put(kind, data, *args, **kwargs):
        if (
            phase == "queue"
            and kind == "job"
            and data.get("repo") == "fixture/other"
            and data["state"] == "QUEUED"
        ) or (phase == "register" and kind == "artifact"):
            block()
        return original_put(kind, data, *args, **kwargs)

    async def download(self, ident, *args, **kwargs):
        assert await asyncio.to_thread(store.get, "job", ident)
        active.set()
        try:
            await asyncio.sleep(30)
        finally:
            stopped.set()

    async def hf_files(_self, _repo, revision):
        return {
            "revision": revision,
            "files": [{"name": "weight.gguf", "size": weight.stat().st_size}],
        }

    async def transfer(*_args, **_kwargs):
        return str(weight)

    def inspect(*args, **kwargs):
        if phase == "verify":
            block()
        return {"sha256": "c" * 64, "metadata": {}, "local_path": str(weight)}

    from controlplane import adapters

    monkeypatch.setattr(store, "put", put)
    monkeypatch.setattr(Jobs, "download", download)
    monkeypatch.setattr(Jobs, "hf_files", hf_files)
    monkeypatch.setattr(Jobs, "transfer", transfer)
    monkeypatch.setattr(adapters, "inspect_artifact", inspect)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        headers = {
            "X-Menagerie-Token": (await client.get("/api/status")).json()["csrf_token"]
        }
        assert (await client.get("/api/registry/models")).status_code == 200
        started = await client.post(
            "/api/downloads",
            headers=headers,
            json={"repo": "fixture/active", "filename": "alive.gguf", "revision": SHA},
        )
        ident = started.json()["id"]
        await asyncio.wait_for(active.wait(), 1)
        then = time.monotonic()
        neighbor = asyncio.create_task(
            client.post(
                "/api/downloads/files",
                headers=headers,
                json={
                    "repo": "fixture/other",
                    "revision": SHA,
                    "selected": ["weight.gguf"],
                },
            )
        )
        try:
            assert await asyncio.to_thread(entered.wait, 1)
            assert time.monotonic() - then < 0.75
            if phase == "queue":
                assert not neighbor.done()
                assert not any(
                    j.get("repo") == "fixture/other" for j in store.list("job")
                )
            else:
                assert (await neighbor).status_code == 200
                assert not store.list("artifact")
            reply, snapshot = await asyncio.wait_for(
                asyncio.gather(
                    client.post(
                        f"/api/downloads/{ident}/stop", headers=headers, json={}
                    ),
                    client.get("/api/registry/models"),
                ),
                0.4,
            )
            assert reply.json()["state"] == "STOPPING"
            assert snapshot.status_code == 200
            await asyncio.wait_for(stopped.wait(), 0.4)
        finally:
            release.set()
            other = (await neighbor).json()["id"]
            try:
                async with asyncio.timeout(3):
                    while store.get("job", other)["state"] not in {
                        "SUCCEEDED",
                        "FAILED",
                    }:
                        await asyncio.sleep(0.01)
            finally:
                await app.state.manager.close()
        assert store.get("job", ident)["state"] == "CANCELLED"
        assert store.get("job", other)["state"] == "SUCCEEDED"
        assert store.list("downloaded_file")[0]["registered_artifact_id"]


def test_http_sink_bounds_pending_writes_without_host_psi_throttling(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(download_worker, "WRITEBACK_WINDOW", 4)
    monkeypatch.setattr(download_worker, "WRITE_CHUNK", 2)
    writes = []
    delays = []

    class NoFallback:
        def consume(self, _size):
            raise AssertionError("supported file should not be paced by host PSI")

    with (tmp_path / "part").open("w+b") as f:

        def sync(fd, offset, length, flags):
            assert fd == f.fileno()
            writes.append((offset, length, flags))

        sink = download_worker._BoundedDownloadFile(
            f, sync, NoFallback(), sleep=delays.append
        )
        assert sink.write(b"x" * 11) == 11
        assert writes == [
            (0, 4, download_worker.SYNC_START),
            (0, 4, download_worker.SYNC_WAIT),
            (4, 4, download_worker.SYNC_START),
        ]
        sink.finish()
        assert writes[3:] == [
            (4, 4, download_worker.SYNC_WAIT),
            (8, 3, download_worker.SYNC_START),
            (8, 3, download_worker.SYNC_WAIT),
        ]
        assert sum(delays) == pytest.approx(11 / download_worker.HTTP_WRITE_LIMIT)
        assert (tmp_path / "part").read_bytes() == b"x" * 11


def test_http_sink_range_restart_and_fallback(tmp_path, monkeypatch):
    import errno

    monkeypatch.setattr(download_worker, "WRITEBACK_WINDOW", 4)
    monkeypatch.setattr(download_worker, "WRITE_CHUNK", 2)
    waits = []
    delays = []

    class Fallback:
        def consume(self, count):
            delays.append(count)

    def sync(_fd, offset, length, flags):
        waits.append((offset, length, flags))
        if len(waits) == 4:
            raise OSError(errno.EOPNOTSUPP, "not available")

    path = tmp_path / "part"
    with path.open("w+b") as f:
        sink = download_worker._BoundedDownloadFile(
            f, sync, Fallback(), sleep=lambda _: None
        )
        sink.write(b"aaaa")
        sink.seek(0)
        sink.truncate()
        sink.write(b"bbbbbbbbbb")
        sink.finish()
    assert path.read_bytes() == b"bbbbbbbbbb"
    assert waits == [
        (0, 4, download_worker.SYNC_START),
        (0, 4, download_worker.SYNC_WAIT),
        (0, 4, download_worker.SYNC_START),
        (0, 4, download_worker.SYNC_WAIT),
    ]
    assert delays == [2]


@pytest.mark.skipif(not hasattr(os, "pwrite"), reason="Linux direct sink")
def test_direct_sink_resume_truncate_and_unaligned_tail(tmp_path, monkeypatch):
    monkeypatch.setattr(download_worker, "DIRECT_BLOCK", 8192)
    monkeypatch.setattr(
        download_worker, "_direct_descriptor", lambda sink: os.dup(sink.fileno())
    )
    reservations = []
    monkeypatch.setattr(
        download_worker,
        "_keep_size_reservation",
        lambda: lambda _fd, offset, length: reservations.append((offset, length)),
    )
    path = tmp_path / "blob.incomplete"
    prefix = b"p" * 4096

    with path.open("w+b") as f:
        f.write(prefix)
        f.flush()
        buffered = download_worker._BoundedDownloadFile(f, None, None)
        buffered.fallback = type("NoWait", (), {"consume": lambda self, size: None})()
        sink = download_worker._DirectDownloadFile(
            buffered, 90000, sleep=lambda _: None
        )
        try:
            assert sink.write(b"a" * 9000) == 9000
            assert sink.tell() == 4096 + 9000
            assert path.stat().st_size == 4096 + 8192  # not padded/reserved length
            # A CDN that ignores Range asks the SDK to rewind and re-download.
            assert sink.seek(4096) == 4096
            sink.truncate()
            assert sink.tell() == path.stat().st_size == 4096
            assert sink.write(b"b" * 8195) == 8195
            sink.finish()
            assert f.tell() == 4096 + 8195
        finally:
            sink.close_direct()
    assert path.read_bytes() == prefix + b"b" * 8195
    assert [x[0] for x in reservations] == [4096, 4096]


@pytest.mark.skipif(not hasattr(os, "pwrite"), reason="Linux direct sink")
def test_direct_sink_falls_back_on_an_unsupported_write(tmp_path, monkeypatch):
    import errno

    monkeypatch.setattr(download_worker, "DIRECT_BLOCK", 4096)
    monkeypatch.setattr(
        download_worker, "_direct_descriptor", lambda sink: os.dup(sink.fileno())
    )
    monkeypatch.setattr(download_worker, "_keep_size_reservation", lambda: None)
    monkeypatch.setattr(
        os,
        "pwrite",
        lambda *_: (_ for _ in ()).throw(OSError(errno.EINVAL, "unsupported")),
    )
    path = tmp_path / "blob.incomplete"
    with path.open("w+b") as f:
        buffered = download_worker._BoundedDownloadFile(f, None, None)
        buffered.fallback = type("NoWait", (), {"consume": lambda self, size: None})()
        sink = download_worker._DirectDownloadFile(
            buffered, 90000, sleep=lambda _: None
        )
        try:
            assert sink.write(b"q" * 4103) == 4103
            sink.finish()
        finally:
            sink.close_direct()
    assert path.read_bytes() == b"q" * 4103


def test_download_read_ahead_is_bounded_and_rewind_drains_writes(monkeypatch):
    import io

    monkeypatch.setattr(download_worker, "DOWNLOAD_LOOKAHEAD", 8)
    monkeypatch.setattr(download_worker, "WRITE_CHUNK", 4)
    entered, release, finished = (threading.Event() for _ in range(3))

    class SlowSink(io.BytesIO):
        def write(self, data):
            entered.set()
            assert release.wait(2)
            return super().write(data)

        def finish(self):
            self.flush()

    sink = SlowSink()
    queued = download_worker._QueuedDownloadFile(sink)

    def produce():
        queued.write(b"cccc")
        finished.set()

    producer = threading.Thread(target=produce)
    try:
        queued.write(b"aaaabbbb")
        assert entered.wait(1) and queued.tell() == 8 and queued.pending_bytes == 8
        producer.start()
        assert not finished.wait(0.05)
        release.set()
        assert finished.wait(1)
        producer.join()
        queued.seek(4)
        queued.truncate()
        queued.write(b"xx")
        queued.finish()
        assert sink.getvalue() == b"aaaaxx"
    finally:
        release.set()
        queued.close_writer()


def test_download_read_ahead_reports_disk_failure(tmp_path):
    class Broken:
        def tell(self):
            return 0

        def write(self, data):
            raise OSError("device write failed")

    queued = download_worker._QueuedDownloadFile(Broken())
    try:
        queued.write(b"abc")
        with pytest.raises(OSError, match="device write failed"):
            queued.finish()
    finally:
        queued.close_writer()


def test_curl_config_keeps_hub_bearer_off_cdn_and_rejects_injection():
    from controlplane import curl_transport

    hub = "https://huggingface.co"
    assert b"Authorization: Bearer example" in curl_transport._config(
        hub + "/file", {"Authorization": "Bearer example"}, hub
    )
    cdn = curl_transport._config(
        'https://cdn.example/file?part="quoted"',
        {"Authorization": "Bearer example", "User-Agent": "Menagerie"},
        hub,
    )
    assert b"Bearer" not in cdn and b"User-Agent: Menagerie" in cdn
    assert curl_transport._config(hub + "/file", {"Range": "bytes=99-"}, hub) is None
    with pytest.raises(ValueError, match="Invalid HTTP option"):
        curl_transport._config(hub + "/file", {"User-Agent": "foo\nurl = evil"}, hub)


def test_curl_headers_never_treat_partial_or_error_as_a_whole_download():
    from io import BytesIO

    from controlplane import curl_transport

    assert curl_transport._successful_headers(
        BytesIO(
            b"HTTP/1.1 302 Found\r\nlocation: https://cdn.example/f\r\n\r\n"
            b"HTTP/2 200\r\ncontent-length: 5\r\n\r\nhello"
        )
    )
    for response in (
        b"HTTP/1.1 206 Partial\r\n\r\nhello",
        b"HTTP/1.1 404 Not Found\r\n\r\nhello",
        b"HTTP/1.1 302 Found\r\n",
        b"HTTP/1.1 200 OK\r\nheader: " + b"x" * (64 * 1024),
    ):
        assert not curl_transport._successful_headers(BytesIO(response))


def child_with_transport_process(pipe, _method, _options):
    import subprocess

    os.setsid()
    with subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"]
    ) as transport:
        pipe.send(("progress", {"worker": os.getpid(), "transport": transport.pid}))
        time.sleep(30)


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux download group")
async def test_cancel_stops_the_http_transport_process():
    observed = asyncio.get_running_loop().create_future()
    task = asyncio.create_task(
        download_worker.run_transfer(
            "file", {}, observed.set_result, target=child_with_transport_process
        )
    )
    pids = await asyncio.wait_for(observed, 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 5)

    def alive(pid):
        try:
            return psutil.Process(pid).status() != psutil.STATUS_ZOMBIE
        except psutil.NoSuchProcess:
            return False

    async with asyncio.timeout(1):
        while any(alive(pid) for pid in pids.values()):
            await asyncio.sleep(0.01)


def test_curl_concatenates_exact_sequential_ranges(monkeypatch):
    import io
    import shutil

    from controlplane import curl_transport

    if not shutil.which("curl"):
        pytest.skip("optional curl transport")
    original = b"joined range bytes!"
    monkeypatch.setattr(curl_transport, "_RANGE_BYTES", 5)
    requested = []

    class RangeHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            start, end = map(int, self.headers["Range"].split("=", 1)[1].split("-"))
            requested.append((start, end))
            part = original[start : end + 1]
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(original)}")
            self.send_header("Content-Length", str(len(part)))
            self.end_headers()
            self.wfile.write(part)

    with ThreadingHTTPServer(("127.0.0.1", 0), RangeHandler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/model"
            sink = io.BytesIO()
            got = curl_transport.get_file(
                url,
                sink,
                {"expected_size": len(original)},
                hub_origin=url,
                rate=1024 * 1024,
                chunk_size=4,
            )
        finally:
            server.shutdown()
            thread.join()
    assert requested == [(0, 4), (5, 9), (10, 14), (15, 18)]
    assert got == len(original)
    assert sink.getvalue() == original


def test_curl_range_header_matches_start_end_and_total():
    import io

    from controlplane import curl_transport

    header = b"HTTP/2 206\r\nContent-Range: bytes 4-7/100\r\n\r\n"
    assert curl_transport._successful_headers(io.BytesIO(header), (4, 7, 100))
    for unit in ((0, 7, 100), (4, 8, 100), (4, 7, 200)):
        assert not curl_transport._successful_headers(io.BytesIO(header), unit)
    assert not curl_transport._successful_headers(
        io.BytesIO(b"HTTP/2 200\r\n\r\n"), (0, 7, 100)
    )
