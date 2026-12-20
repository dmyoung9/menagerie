"""Coordinated restart and bounded, in-process server diagnostics."""

import asyncio
import logging
import sqlite3
from collections import deque

from .manager import Conflict, redact

log = logging.getLogger("menagerie.system")
BUSY_JOBS = {"QUEUED", "RUNNING", "STOPPING"}
DRAIN_SECONDS = 300


class SystemLog(logging.Handler):
    """Capture server diagnostics, not HTTP access logs or request bodies."""

    def __init__(self):
        super().__init__(level=logging.INFO)
        self.lines = deque(maxlen=300)
        self.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
        )

    def emit(self, record):
        line = redact(self.format(record))
        self.lines.append(line[:2000] + ("…" if len(line) > 2000 else ""))

    def text(self):
        with self.lock:
            return "\n".join(self.lines)[-64 * 1024 :]


class CoordinatedRestart:
    def __init__(self, app, store, manager, jobs, updates):
        self.app = app
        self.store = store
        self.manager = manager
        self.jobs = jobs
        self.updates = updates
        self.task = None
        self.state = "idle"
        self.error = None

    @property
    def draining(self):
        return self.state in {"draining", "restarting"}

    def _updating(self):
        return self.updates.draining or any(
            task is not None and not task.done()
            for task in (self.updates.task, self.updates.installer.task)
        )

    def begin(self):
        restart = getattr(self.app.state, "request_restart", None)
        if restart is None:
            raise Conflict("This launcher does not support a graceful restart.")
        if self.draining or self.manager.stopping or self._updating():
            raise Conflict("A restart or app update is already in progress.")
        self.state = "draining"
        self.error = None
        self.task = asyncio.create_task(self._finish(restart))

    def _jobs_busy(self):
        return any(job["state"] in BUSY_JOBS for job in self.store.list("job"))

    def _work_busy(self):
        return (
            self.updates.admitted
            or self.manager.waiting
            or any(self.manager.inflight.values())
            or any(not task.done() for task in self.jobs.download_tasks.values())
            or self.manager.lock.locked()
        )

    async def _finish(self, restart):
        # Allow the HTTP acceptance response to flush before closing listeners.
        await asyncio.sleep(0.1)
        try:
            async with asyncio.timeout(DRAIN_SECONDS):
                while True:
                    if self._updating() or self.manager.stopping:
                        raise Conflict(
                            "Another shutdown or update started first. No restart was requested."
                        )
                    if not self._work_busy():
                        try:
                            jobs_busy = await asyncio.to_thread(self._jobs_busy)
                        except sqlite3.OperationalError as error:
                            if (
                                "locked" not in str(error).lower()
                                and "busy" not in str(error).lower()
                            ):
                                raise
                        else:
                            if (
                                not jobs_busy
                                and not self._work_busy()
                                and not self._updating()
                            ):
                                self.state = "restarting"
                                self.manager.stopping = True
                                log.info(
                                    "Graceful restart: work drained; stopping runtimes"
                                )
                                restart()
                                return
                    await asyncio.sleep(0.25)
        except TimeoutError:
            self.error = (
                "Active work did not finish in time. The server was not restarted."
            )
        except Conflict as error:
            self.error = str(error)
        except (OSError, ValueError, sqlite3.Error):
            self.error = "Menagerie could not verify that it was safe to restart. The server was not restarted."
            log.warning("Graceful restart did not reach shutdown", exc_info=True)
        self.state = "failed"

    async def close(self):
        if self.task and not self.task.done():
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
