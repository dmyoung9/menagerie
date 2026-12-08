"""Run one Hub transfer in an isolated, stoppable process.

Cancelling an await on a Python thread does not stop its transfer. Both Hub
download methods can also use native code/threads, so progress callbacks alone
are not a reliable cancellation boundary.
"""

import asyncio
import ctypes
import errno
import io
import mmap
import multiprocessing as mp
import os
import signal
import stat
import sys
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from tqdm.auto import tqdm

from . import curl_transport

MIB = 1024**2
WRITE_CHUNK = 256 * 1024
WRITEBACK_WINDOW = 16 * MIB
HTTP_WRITE_LIMIT = 24 * MIB
DIRECT_BLOCK = MIB
DIRECT_ALIGNMENT = 4096
DIRECT_MIN_FILE = 64 * MIB
DOWNLOAD_LOOKAHEAD = 8 * MIB
RESERVE_WINDOW = 32 * MIB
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


class _BoundedDownloadFile:
    """Cap dirty bytes from this file rather than reacting to unrelated I/O.

    The Hub library owns the HTTP request, retry, seek/truncate and cache
    promotion. Keep at most one 16 MiB range submitted and one filling.
    Waiting happens inside the disposable download process, not the daemon.
    """

    def __init__(self, file, writeback, fallback, *, sleep=time.sleep):
        self.file = file
        self.writeback = writeback
        self.fallback = fallback
        self.sleep = sleep
        self.start = file.tell()
        self.filling = 0
        self.pending = None
        try:
            self.fd = file.fileno()
            if not stat.S_ISREG(os.fstat(self.fd).st_mode):
                self.writeback = None
        except (OSError, ValueError):
            self.writeback = None

    def __getattr__(self, name):
        return getattr(self.file, name)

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
        self.pending = (self.start, self.filling)
        self._sync_range(self.pending, SYNC_START)
        self.start += self.filling
        self.filling = 0

    def write(self, data):
        # Also bound the chunk size if the SDK changes its iterator defaults.
        for start in range(0, len(data), WRITE_CHUNK):
            end = min(start + WRITE_CHUNK, len(data))
            while start < end:
                limit = end
                if self.writeback is not None:
                    limit = min(end, start + WRITEBACK_WINDOW - self.filling)
                chunk = data[start:limit]
                if self.writeback is not None:
                    self.sleep(len(chunk) / HTTP_WRITE_LIMIT)
                else:
                    self.fallback.consume(len(chunk))
                if self.file.write(chunk) != len(chunk):
                    raise OSError("Short write to model download cache")
                start = limit
                if self.writeback is not None:
                    self.filling += len(chunk)
                    if self.filling == WRITEBACK_WINDOW:
                        self._submit_window()
        return len(data)

    def finish(self):
        self._submit_window()
        if self.pending:
            self._sync_range(self.pending, SYNC_WAIT)
            self.pending = None

    def truncate(self, size=None):
        # The Hub can restart an in-flight attempt if Range was ignored.
        # Wait for submitted pages before resetting the tracked offsets.
        self.finish()
        size = self.file.truncate(size)
        self.start = self.file.tell()
        self.filling = 0
        return size


def _direct_descriptor(file):
    # Reopen the Hub's existing temporary file rather than handling any
    # upstream paths ourselves. The independent description has no O_APPEND.
    fd = os.open(
        f"/proc/self/fd/{file.fileno()}", os.O_WRONLY | os.O_DIRECT | os.O_CLOEXEC
    )
    original, direct = os.fstat(file.fileno()), os.fstat(fd)
    if (original.st_dev, original.st_ino) != (direct.st_dev, direct.st_ino):
        os.close(fd)
        raise OSError(errno.EIO, "Model cache descriptor changed")
    return fd


def _keep_size_reservation():
    try:
        allocate = ctypes.CDLL(None, use_errno=True).fallocate
    except (AttributeError, OSError):
        return None
    allocate.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_int64, ctypes.c_int64)
    allocate.restype = ctypes.c_int

    def reserve(fd, offset, length):
        if allocate(fd, 1, offset, length) != 0:  # FALLOC_FL_KEEP_SIZE
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))

    return reserve


class _DirectDownloadFile:
    """Sequential direct writes keep bulk data out of the shared page cache.

    The SDK still owns the transfer and the cache's temp-file lifecycle.
    A 1 MiB bounce buffer satisfies direct-I/O alignment with at most one
    write in flight. No padding or reservation changes the visible file size.
    """

    def __init__(self, sink, size, *, sleep=time.sleep):
        self.sink = sink
        self.size = size
        self.sleep = sleep
        self.offset = sink.tell()
        self.reserved = self.offset
        self.used = 0
        self.fd = None
        self.buffer = None
        self.reserve = _keep_size_reservation()
        if self.offset % DIRECT_ALIGNMENT == 0:
            sink.flush()
            try:
                self.fd = _direct_descriptor(sink)
            except OSError as exc:
                if exc.errno not in NOT_SUPPORTED | {
                    errno.EACCES,
                    errno.EPERM,
                    errno.ENOENT,
                }:
                    raise
            if self.fd is not None:
                try:
                    self.buffer = mmap.mmap(-1, DIRECT_BLOCK)
                except BaseException:
                    self.close_direct()
                    raise

    def close_direct(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None
        if self.buffer is not None:
            self.buffer.close()
            self.buffer = None

    def __getattr__(self, name):
        return getattr(self.sink, name)

    def tell(self):
        if self.fd is None:
            return self.sink.tell()
        return self.offset + self.used

    def _commit_aligned(self, data):
        if self.fd is None:
            self.sink.write(data)
            return
        started = time.monotonic()
        end = self.offset + len(data)
        if self.reserve and end > self.reserved:
            length = min(RESERVE_WINDOW, self.size - self.offset)
            if length > 0:
                try:
                    self.reserve(self.fd, self.offset, length)
                except OSError as exc:
                    if exc.errno not in NOT_SUPPORTED | {errno.EPERM}:
                        raise
                    self.reserve = None
                else:
                    self.reserved = self.offset + length
        try:
            written = os.pwrite(self.fd, data, self.offset)
        except OSError as exc:
            if exc.errno not in NOT_SUPPORTED:
                raise
            # Stop using this descriptor; keep the mapped storage alive
            # until the current view has been consumed and released.
            self.sink.seek(self.offset)
            self.sink.start = self.offset
            self.sink.write(data)
            os.close(self.fd)
            self.fd = None
            return
        if written != len(data):
            raise OSError("Short direct write to model download cache")
        self.offset = end
        # Count time actually waiting for the write against the pacing
        # interval. A stalled write cannot accumulate credit for a burst.
        delay = len(data) / HTTP_WRITE_LIMIT - (time.monotonic() - started)
        if delay > 0:
            self.sleep(delay)

    def _drain(self):
        if self.fd is None or not self.used:
            return
        aligned = self.used - self.used % DIRECT_ALIGNMENT
        if aligned:
            with memoryview(self.buffer)[:aligned] as view:
                self._commit_aligned(view)
        if aligned != self.used:
            # Only the final unaligned tail uses ordinary buffered I/O.
            if self.fd is not None:
                self.sink.seek(self.offset)
                self.sink.start = self.offset
            size = self.sink.write(self.buffer[aligned : self.used])
            if self.fd is not None:
                self.offset += size
        self.used = 0

    def write(self, data):
        start = 0
        while start < len(data):
            if self.fd is None:
                self.sink.write(data[start:])
                break
            size = min(DIRECT_BLOCK - self.used, len(data) - start)
            self.buffer[self.used : self.used + size] = data[start : start + size]
            self.used += size
            start += size
            if self.used == DIRECT_BLOCK:
                self._drain()
        return len(data)

    def seek(self, offset, whence=os.SEEK_SET):
        self._drain()
        self.sink.finish()
        self.offset = self.sink.seek(offset, whence)
        self.sink.start = self.offset
        if self.offset % DIRECT_ALIGNMENT:
            self.close_direct()
        return self.offset

    def truncate(self, size=None):
        self._drain()
        if self.fd is not None:
            self.sink.seek(self.offset)
        result = self.sink.truncate(size)
        self.reserved = min(result, self.tell())
        return result

    def finish(self):
        self._drain()
        if self.fd is not None:
            self.sink.seek(self.offset)
        self.sink.finish()
        self.sink.flush()


class _QueuedDownloadFile:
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


def _configure_linux_transfer(max_file_size, *, child_group=False):
    from huggingface_hub import constants, file_download

    # Native Xet bypasses the HTTP pacer. Keep it only when the size is
    # unknown or outside the Hub client's ordinary HTTP download limit.
    if max_file_size is not None and max_file_size <= constants.MAX_HTTP_DOWNLOAD_SIZE:
        constants.HF_HUB_DISABLE_XET = True
    else:
        os.environ.update(
            HF_XET_HIGH_PERFORMANCE="0",
            HF_XET_FIXED_DOWNLOAD_CONCURRENCY="1",
            HF_XET_DATA_MAX_CONCURRENT_FILE_DOWNLOADS="1",
            HF_XET_RECONSTRUCT_WRITE_SEQUENTIALLY="1",
            HF_XET_RECONSTRUCTION_DOWNLOAD_BUFFER_SIZE="64mb",
            HF_XET_RECONSTRUCTION_DOWNLOAD_BUFFER_PERFILE_SIZE="16mb",
            HF_XET_RECONSTRUCTION_DOWNLOAD_BUFFER_LIMIT="128mb",
            HF_XET_RECONSTRUCTION_MIN_PREFETCH_BUFFER="64mb",
        )
    constants.DOWNLOAD_CHUNK_SIZE = WRITE_CHUNK
    http_get = file_download.http_get
    writeback = _range_writeback()

    def bounded_http_get(url, temp_file, **options):
        # Some Hub versions retry by recursively calling http_get with the
        # same sink. Preserve its outstanding write window and offset.
        if isinstance(temp_file, (_BoundedDownloadFile, _QueuedDownloadFile)):
            return http_get(url, temp_file, **options)
        sink = _BoundedDownloadFile(
            temp_file, writeback, _DownloadPacer(_io_full_total)
        )
        size = options.get("expected_size")
        direct = read_ahead = None
        if size is not None and size >= DIRECT_MIN_FILE:
            if hasattr(os, "O_DIRECT"):
                direct = sink = _DirectDownloadFile(sink, size)
            read_ahead = sink = _QueuedDownloadFile(sink)
        try:
            received = None
            if child_group and read_ahead is not None:
                received = curl_transport.get_file(
                    url,
                    sink,
                    options,
                    hub_origin=constants.ENDPOINT,
                    rate=HTTP_WRITE_LIMIT,
                    chunk_size=WRITE_CHUNK,
                )
            if received != size or received is None:
                if received:
                    options = {**options, "resume_size": received}
                http_get(url, sink, **options)
            sink.finish()
        finally:
            if read_ahead is not None:
                read_ahead.close_writer()
            if direct is not None:
                direct.close_direct()

    file_download.http_get = bounded_http_get


def _download_child(pipe, method, options):
    child_group = False
    if sys.platform.startswith("linux"):
        try:
            os.setsid()
            child_group = True
        except OSError:
            pass  # No curl children unless cancellation can reap the group.
    parent = mp.parent_process()
    wire_lock = threading.Lock()
    # tqdm's default process-shared lock allocates a named semaphore. This
    # worker can be killed, so keep progress serialization thread-local.
    tqdm.set_lock(threading.RLock())

    def send(value):
        with wire_lock:
            pipe.send(value)

    def watch_parent():
        if parent is not None:
            parent.join()
            if child_group:
                os.killpg(os.getpid(), signal.SIGKILL)
            os._exit(1)  # A killed daemon must not leave transfers behind.

    threading.Thread(target=watch_parent, daemon=True).start()

    class Progress(tqdm):
        def __init__(self, *args, **kwargs):
            kwargs.update(file=io.StringIO(), disable=False)
            self.last_report = 0.0
            super().__init__(*args, **kwargs)

        def update(self, n=1):
            result = super().update(n)
            now = time.monotonic()
            if self.unit == "B" and now - self.last_report >= 1:
                self.last_report = now
                send(
                    (
                        "progress",
                        {
                            "done_bytes": self.n,
                            "total_bytes": self.total,
                            "rate_bytes_per_second": self.format_dict.get("rate"),
                        },
                    )
                )
            return result

    try:
        from huggingface_hub import hf_hub_download, snapshot_download

        options = dict(options)
        max_file_size = options.pop("_menagerie_max_file_size", None)
        if sys.platform.startswith("linux"):
            _configure_linux_transfer(max_file_size, child_group=child_group)
            if method == "snapshot":
                options = {**options, "max_workers": 1}
        transfer = {"file": hf_hub_download, "snapshot": snapshot_download}[method]
        send(("done", transfer(**options, tqdm_class=Progress)))
    except Exception as exc:
        # Never include raw upstream errors in a frontend response. The owner
        # redacts URLs and credentials before persisting the resulting message.
        send(("error", str(exc)[:1500]))
    finally:
        pipe.close()


def _io_full_total():
    # Linux PSI is observational. No scheduler, priority or kernel settings
    # are changed. Unavailable PSI (including Windows) is not interpreted as
    # pressure; dashboard isolation and manual cancellation still apply.
    try:
        for line in Path("/proc/pressure/io").read_text().splitlines():
            if line.startswith("full "):
                return int(line.split("total=", 1)[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def _stop_transfer(process, *, force=False):
    if sys.platform.startswith("linux"):
        try:
            if os.getpgid(process.pid) == process.pid:
                os.killpg(process.pid, signal.SIGKILL if force else signal.SIGTERM)
                return
        except ProcessLookupError:
            return
    (process.kill if force else process.terminate)()


async def run_transfer(method, options, report, *, target=_download_child):
    context = mp.get_context("spawn")
    read, write = context.Pipe(duplex=False)
    process = context.Process(target=target, args=(write, method, options), daemon=True)
    try:
        process.start()
    except BaseException:
        read.close()
        write.close()
        raise
    write.close()
    result = None
    try:
        open_pipe = True
        while True:
            while open_pipe and read.poll():
                try:
                    kind, value = read.recv()
                except EOFError:
                    open_pipe = False
                    break
                if kind == "progress":
                    report(value)
                else:
                    result = (kind, value)
            if not process.is_alive():
                # An exit can race the first poll with a final message.
                if not open_pipe or not read.poll():
                    break
                continue
            await asyncio.sleep(0.05)
        if process.exitcode != 0 or result is None:
            raise RuntimeError("Download worker stopped unexpectedly; retry explicitly")
        if result[0] == "error":
            raise RuntimeError(result[1])
        return result[1]
    finally:
        read.close()
        if process.is_alive():
            _stop_transfer(process)
            # A slow teardown must not block the dashboard event loop.
            deadline = asyncio.get_running_loop().time() + 0.2
            try:
                while process.is_alive():
                    remaining = deadline - asyncio.get_running_loop().time()
                    if remaining <= 0:
                        break
                    await asyncio.sleep(min(remaining, 0.05))
            finally:
                if process.is_alive():
                    _stop_transfer(process, force=True)
            while process.is_alive():
                await asyncio.sleep(0.05)
        process.join()
        process.close()
