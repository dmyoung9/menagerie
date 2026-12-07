"""Run one Hub transfer in an isolated, stoppable process.

Cancelling an await on a Python thread does not stop its transfer. Both Hub
download methods can also use native code/threads, so progress callbacks alone
are not a reliable cancellation boundary.
"""

import asyncio
import io
import multiprocessing as mp
import os
import threading
import time
from pathlib import Path

from huggingface_hub import hf_hub_download, snapshot_download
from tqdm.auto import tqdm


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
        transfer = {"file": hf_hub_download, "snapshot": snapshot_download}[method]
        send(("done", transfer(**options, tqdm_class=Progress)))
    except Exception as exc:
        # Never include raw upstream errors in a frontend response. The owner
        # redacts URLs and credentials before persisting the resulting message.
        send(("error", str(exc)[:1500]))
    finally:
        pipe.close()


class StoragePressure(RuntimeError):
    """The transfer stopped before further competing with system storage."""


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
        pressure_at = time.monotonic()
        pressure_total = _io_full_total()
        congested = 0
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
            now = time.monotonic()
            elapsed = now - pressure_at
            if elapsed >= 0.5:
                total = _io_full_total()
                if (
                    total is not None
                    and pressure_total is not None
                    and total - pressure_total >= elapsed * 0.30 * 1_000_000
                ):
                    congested += 1
                else:
                    congested = 0
                if congested >= 3:
                    raise StoragePressure(
                        "Download stopped because storage is under sustained pressure. "
                        "Retry when the system is less busy; cached files are kept."
                    )
                pressure_at, pressure_total = now, total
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
