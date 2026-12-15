"""Bounded writes to a caller-owned binary stream, independent of the transport."""

from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

MIB = 1024**2
WRITE_CHUNK = 256 * 1024
DOWNLOAD_LOOKAHEAD = MIB
# A byte limit alone would allow a million Futures for one-byte writes.
MAX_PENDING_WRITES = DOWNLOAD_LOOKAHEAD // WRITE_CHUNK


class DownloadFile:
    def __init__(self, file):
        self.file = file

    def __getattr__(self, name):
        return getattr(self.file, name)

    def write(self, data):
        for offset in range(0, len(data), WRITE_CHUNK):
            self._write_chunk(data[offset : offset + WRITE_CHUNK])
        return len(data)

    def _write_chunk(self, chunk):
        if self.file.write(chunk) != len(chunk):
            raise OSError("Short write to model download cache")

    def finish(self):
        self.file.flush()

    def seek(self, *args):
        self.finish()
        return self.file.seek(*args)

    def truncate(self, size=None):
        self.finish()
        return self.file.truncate(size)


class QueuedDownloadFile:
    """Overlap HTTP reads and sequential disk writes with bounded memory.

    A slow write must not pause each socket read. The SDK sees accepted bytes;
    verification and cache promotion still wait for every write to finish.
    """

    def __init__(self, sink):
        self.sink = sink
        self.position = sink.tell()
        self.pending = deque()
        self.pending_bytes = 0
        self.writer = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="model-writer"
        )

    def __getattr__(self, name):
        return getattr(self.sink, name)

    def _complete_one(self):
        size, future = self.pending.popleft()
        self.pending_bytes -= size
        future.result()

    def _drain(self):
        while self.pending:
            self._complete_one()

    def write(self, data):
        for offset in range(0, len(data), WRITE_CHUNK):
            chunk = bytes(data[offset : offset + WRITE_CHUNK])
            while self.pending and (
                self.pending[0][1].done()
                or len(self.pending) >= MAX_PENDING_WRITES
                or self.pending_bytes + len(chunk) > DOWNLOAD_LOOKAHEAD
            ):
                self._complete_one()
            self.pending.append(
                (len(chunk), self.writer.submit(self.sink.write, chunk))
            )
            self.pending_bytes += len(chunk)
            self.position += len(chunk)
        return len(data)

    def tell(self):
        return self.position

    def flush(self):
        self._drain()
        self.sink.flush()

    def seek(self, *args):
        self._drain()
        self.position = self.sink.seek(*args)
        return self.position

    def truncate(self, size=None):
        self._drain()
        result = self.sink.truncate(size)
        self.position = self.sink.tell()
        return result

    def finish(self):
        self._drain()
        self.sink.finish()

    def close_writer(self):
        self.writer.shutdown(wait=True, cancel_futures=True)


@contextmanager
def download_sink(file, *, queued, factory=DownloadFile):
    """Finish accepted writes before the Hub can promote the temporary file."""
    sink = factory(file)
    if queued:
        sink = QueuedDownloadFile(sink)
    try:
        yield sink
        sink.finish()
    finally:
        if queued:
            sink.close_writer()
