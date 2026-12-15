"""Run one Hub transfer in an isolated, stoppable process.

Cancelling an await on a Python thread does not stop its transfer. Both Hub
download methods can also use native code/threads, so progress callbacks alone
are not a reliable cancellation boundary.
"""

import asyncio
import io
import multiprocessing as mp
import os
import signal
import sys
import threading
import time
from multiprocessing.connection import wait

from tqdm.auto import tqdm

from . import curl_transport
from .download_io import (
    MIB,
    WRITE_CHUNK,
    DownloadFile,
    QueuedDownloadFile,
    download_sink,
)

QUEUED_MIN_FILE = 64 * MIB


def _configure_transfer(max_file_size, *, factory=DownloadFile, child_group=False):
    from huggingface_hub import constants, file_download

    # Native Xet bypasses the HTTP writer. Keep it only when the size is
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

    def bounded_http_get(url, temp_file, **options):
        # Some Hub versions retry by recursively calling http_get with the
        # same sink. Preserve its outstanding write window and offset.
        if isinstance(temp_file, (DownloadFile, QueuedDownloadFile)):
            return http_get(url, temp_file, **options)
        size = options.get("expected_size")
        queued = size is not None and size >= QUEUED_MIN_FILE
        with download_sink(temp_file, queued=queued, factory=factory) as sink:
            received = None
            if child_group and queued:
                received = curl_transport.get_file(
                    url,
                    sink,
                    options,
                    hub_origin=constants.ENDPOINT,
                    chunk_size=WRITE_CHUNK,
                )
            if received != size or received is None:
                if received:
                    options = {**options, "resume_size": received}
                http_get(url, sink, **options)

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
        factory = DownloadFile
        if sys.platform.startswith("linux"):
            from .linux_writeback import writer_factory

            factory = writer_factory()
        _configure_transfer(max_file_size, factory=factory, child_group=child_group)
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
        # Windows PipeConnection.poll() peeks the named pipe and can raise
        # ERROR_BROKEN_PIPE on normal EOF. wait() reports EOF as readable so
        # recv() can drain the final message and then handle the closed writer.
        while True:
            while open_pipe and wait([read], timeout=0):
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
                if not open_pipe or not wait([read], timeout=0):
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
