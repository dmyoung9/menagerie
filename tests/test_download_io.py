import io
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from controlplane import download_io, download_worker


def test_portable_sdk_transfer_flushes_before_handoff(tmp_path, monkeypatch):
    from huggingface_hub import constants, file_download

    payload = bytes(range(256)) * 5000

    class Repository(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    # Configure the SDK as in a portable child, restoring globals at teardown.
    monkeypatch.setattr(file_download, "http_get", file_download.http_get)
    monkeypatch.setattr(constants, "HF_HUB_DISABLE_XET", False)
    monkeypatch.setattr(constants, "DOWNLOAD_CHUNK_SIZE", 1024)
    monkeypatch.setattr(download_worker, "QUEUED_MIN_FILE", 1)
    download_worker._configure_transfer(len(payload))
    path = tmp_path / "weights.partial"
    with ThreadingHTTPServer(("127.0.0.1", 0), Repository) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with path.open("wb") as file:
                file_download.http_get(
                    f"http://127.0.0.1:{server.server_port}/weights",
                    file,
                    expected_size=len(payload),
                )
                assert not file.closed
                assert path.stat().st_size == len(payload)
        finally:
            server.shutdown()
            thread.join()
    installed = path.rename(tmp_path / "weights")
    assert installed.read_bytes() == payload


@pytest.mark.parametrize("queued", [False, True])
def test_portable_writer_restarts_without_a_file_descriptor(queued):
    stream = io.BytesIO(b"prefix-")
    stream.seek(0, 2)
    with download_io.download_sink(stream, queued=queued) as sink:
        data = bytearray(b"partial")
        sink.write(data)
        data[:] = b"changed"
        sink.flush()
        assert stream.getvalue() == b"prefix-partial"
        assert sink.seek(7) == 7
        assert sink.truncate() == 7
        sink.write(b"complete")
        assert sink.tell() == 15
    assert stream.getvalue() == b"prefix-complete"


@pytest.mark.parametrize("queued", [False, True])
def test_short_write_cannot_be_promoted(queued):
    class Short(io.BytesIO):
        def write(self, data):
            return super().write(data[:-1])

    with pytest.raises(OSError, match="Short write"):
        with download_io.download_sink(Short(), queued=queued) as sink:
            sink.write(b"payload")


def test_portable_hub_retry_uses_one_writer(tmp_path, monkeypatch):
    from huggingface_hub import constants, file_download

    first = []

    def get(url, sink, **options):
        if not first:
            first.append(sink)
            sink.write(b"partial")
            file_download.http_get(url, sink, resume_size=sink.tell())
        else:
            assert first[0] is sink
            assert options["resume_size"] == 7
            sink.seek(0)
            sink.truncate()
            sink.write(b"whole file")

    monkeypatch.setattr(file_download, "http_get", get)
    monkeypatch.setattr(constants, "HF_HUB_DISABLE_XET", False)
    monkeypatch.setattr(constants, "DOWNLOAD_CHUNK_SIZE", 1024)
    monkeypatch.setattr(download_worker, "QUEUED_MIN_FILE", 1)
    download_worker._configure_transfer(10)
    assert constants.HF_HUB_DISABLE_XET
    path = tmp_path / "partial"
    with path.open("wb") as file:
        file_download.http_get("fixture", file, expected_size=10)
        assert isinstance(first[0], download_io.QueuedDownloadFile)
        assert file.tell() == 10
    assert path.read_bytes() == b"whole file"


def test_download_read_ahead_is_bounded_and_rewind_drains_writes(monkeypatch):
    monkeypatch.setattr(download_io, "DOWNLOAD_LOOKAHEAD", 8)
    monkeypatch.setattr(download_io, "WRITE_CHUNK", 4)
    entered, release, finished = (threading.Event() for _ in range(3))

    class SlowSink(io.BytesIO):
        def write(self, data):
            entered.set()
            assert release.wait(2)
            return super().write(data)

        def finish(self):
            self.flush()

    sink = SlowSink()
    queued = download_io.QueuedDownloadFile(sink)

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

    queued = download_io.QueuedDownloadFile(Broken())
    try:
        queued.write(b"abc")
        with pytest.raises(OSError, match="device write failed"):
            queued.finish()
    finally:
        queued.close_writer()
