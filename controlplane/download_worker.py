"""Run one Hub transfer in an isolated, stoppable process.

Cancelling an await on a Python thread does not stop its transfer. Both Hub
download methods can also use native code/threads, so progress callbacks alone
are not a reliable cancellation boundary.
"""

import asyncio
import io
import multiprocessing as mp
import os
import sys
import threading
import time
from collections import deque
from importlib import import_module
from pathlib import Path

from tqdm.auto import tqdm

MIB = 1024**2
WRITE_CHUNK = 256 * 1024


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


def _paced_response(response, pacer, stream_base):
    # Don't pace redirects, metadata HEAD requests, or error payloads.
    if response.request.method != "GET" or response.status_code not in (200, 206):
        return
    if response.is_stream_consumed or response.is_closed:
        return

    stream = response.stream

    class PacedStream(stream_base):
        def __iter__(self):
            for data in stream:
                for start in range(0, len(data), WRITE_CHUNK):
                    chunk = data[start : start + WRITE_CHUNK]
                    pacer.consume(len(chunk))
                    yield chunk

        def close(self):
            stream.close()

    response.stream = PacedStream()


def _configure_linux_transfer(max_file_size):
    from huggingface_hub import constants, set_client_factory
    from huggingface_hub.utils import _http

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
    pacer = _DownloadPacer(_io_full_total)

    def make_client():
        client = _http.default_client_factory()
        stream_base = type(client).__module__.split(".", 1)[0]
        sync_stream = import_module(stream_base).SyncByteStream
        client.event_hooks["response"].append(
            lambda response: _paced_response(response, pacer, sync_stream)
        )
        return client

    set_client_factory(make_client)


def _download_child(pipe, method, options):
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
            _configure_linux_transfer(max_file_size)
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
            process.terminate()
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
                    process.kill()
            while process.is_alive():
                await asyncio.sleep(0.05)
        process.join()
        process.close()
