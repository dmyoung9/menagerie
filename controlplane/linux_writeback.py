"""Linux range writeback for the shared download writer."""

import ctypes
import errno
import os
import stat
import time
from collections import deque
from pathlib import Path

from .download_io import MIB, DownloadFile

WRITEBACK_WINDOW = MIB
NOT_SUPPORTED = {errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP}
SYNC_START = 2  # SYNC_FILE_RANGE_WRITE
SYNC_WAIT = 1 | 2 | 4  # WAIT_BEFORE | WRITE | WAIT_AFTER


class _DownloadPacer:
    """Keep applying backpressure without closing the Hub response."""

    def __init__(self, pressure, clock=time.monotonic, sleep=time.sleep):
        self._pressure = pressure
        self._clock = clock
        self._sleep = sleep
        self._at = clock()
        self._total = pressure()
        self._samples = deque()
        self._last_change = self._at
        self.rate = 8 * MIB

    def _adapt(self, now, total):
        if total is None or self._total is None or total < self._total:
            # No trustworthy pressure history; retain the current write bound.
            self._samples.clear()
            return
        elapsed = now - self._at
        fraction = (total - self._total) / (elapsed * 1_000_000)
        self._samples.append((self._at, now, fraction))
        while self._samples[0][1] <= now - 4:
            self._samples.popleft()

        # Require sustained pressure, rather than one unlucky sample, to
        # back off. At high pressure this reacts within about one second.
        busy = sum(
            end - max(start, now - 1.25)
            for start, end, pressure in self._samples
            if end > now - 1.25 and pressure >= 0.05
        )
        if busy >= 0.65 and now - self._last_change >= 0.75:
            self.rate = max(MIB, self.rate // 2)
            self._last_change = now
            return

        # Probe upwards on low *average* pressure, even if brief flushes
        # continue. Thus a recoverable transfer cannot get stuck waiting
        # for an entirely spike-free interval.
        if self._samples[0][0] > now - 4 or now - self._last_change < 3:
            return
        mean = (
            sum(
                (end - max(start, now - 4)) * pressure
                for start, end, pressure in self._samples
            )
            / 4
        )
        if mean < 0.02:
            self.rate = min(16 * MIB, self.rate + MIB)
            self._last_change = now

    def consume(self, size):
        now = self._clock()
        if now - self._at >= 0.25:
            total = self._pressure()
            self._adapt(now, total)
            self._at, self._total = now, total
        # Sleep even after a long stall: never build up credit for a burst.
        self._sleep(size / self.rate)


def _range_writeback():
    """Linux per-file writeback, not a filesystem/disk cache flush."""
    try:
        sync = ctypes.CDLL(None, use_errno=True).sync_file_range
    except (AttributeError, OSError):
        return None
    sync.argtypes = (ctypes.c_int, ctypes.c_int64, ctypes.c_int64, ctypes.c_uint)
    sync.restype = ctypes.c_int

    def writeback(fd, offset, length, flags):
        if sync(fd, offset, length, flags) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))

    return writeback


def _io_full_total():
    # Linux PSI is observational. No scheduler, priority or kernel settings
    # are changed. Unavailable PSI is not interpreted as
    # pressure; dashboard isolation and manual cancellation still apply.
    try:
        for line in Path("/proc/pressure/io").read_text().splitlines():
            if line.startswith("full "):
                return int(line.split("total=", 1)[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


class LinuxDownloadFile(DownloadFile):
    """Cap dirty bytes from this file rather than reacting to unrelated I/O.

    The Hub library owns the HTTP request, retry, seek/truncate and cache
    promotion. Keep at most one 1 MiB range submitted and one filling.
    Waiting happens inside the disposable download process, not the daemon.
    """

    def __init__(self, file, writeback, fallback=None):
        super().__init__(file)
        self.writeback = writeback
        self.fallback = fallback
        self.filling = 0
        self.pending = None
        try:
            self.fd = file.fileno()
            if not stat.S_ISREG(os.fstat(self.fd).st_mode):
                self.writeback = None
        except (OSError, ValueError):
            self.writeback = None

    def _sync_range(self, interval, flags):
        if self.writeback is None:
            return
        try:
            self.writeback(self.fd, *interval, flags)
        except OSError as exc:
            # Real I/O failures surface to the Hub job; only an unsupported
            # facility falls back to the conservative buffered pacing path.
            if exc.errno not in NOT_SUPPORTED:
                raise
            self.writeback = None

    def _submit_window(self):
        if self.writeback is None or not self.filling:
            return
        self.file.flush()
        if self.pending:
            self._sync_range(self.pending, SYNC_WAIT)
        self.pending = (self.file.tell() - self.filling, self.filling)
        self._sync_range(self.pending, SYNC_START)
        self.filling = 0

    def _write_chunk(self, chunk):
        while chunk:
            if self.writeback is None:
                if self.fallback is None:
                    self.fallback = _DownloadPacer(_io_full_total)
                self.fallback.consume(len(chunk))
                return super()._write_chunk(chunk)
            size = min(len(chunk), WRITEBACK_WINDOW - self.filling)
            super()._write_chunk(chunk[:size])
            self.filling += size
            if self.filling == WRITEBACK_WINDOW:
                self._submit_window()
            chunk = chunk[size:]

    def finish(self):
        self._submit_window()
        if self.pending:
            self._sync_range(self.pending, SYNC_WAIT)
            self.pending = None

        if self.writeback is None:
            super().finish()


def writer_factory():
    writeback = _range_writeback()
    return lambda file: LinuxDownloadFile(file, writeback)
