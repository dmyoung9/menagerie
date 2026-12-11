"""Finish the approved download, drain work, then hand off to the launcher."""

import asyncio
import json
import logging
import sqlite3

from .app_update_install import UpdateError
from .update_supervisor import identity, record, result

log = logging.getLogger(__name__)


class CoordinatedUpdate:
    def __init__(self, app, installer, store, manager, jobs, handoff):
        self.app = app
        self.installer = installer
        self.store = store
        self.manager = manager
        self.jobs = jobs
        self.handoff = handoff
        self.task = None
        self.draining = False
        self.admitted = 0
        self.failure = None

    def snapshot(self):
        state = self.installer.snapshot()
        if self.draining:
            phase = "restarting" if self.manager.stopping else "draining"
            return state | {"state": phase, "message": None}
        if self.failure is not None:
            return state | self.failure
        if self.task is None or self.task.done():
            restart = result(self.store.root)
            if restart:
                return state | restart
            if state["state"] == "ready":
                # A verified prior download is not itself a pending update.
                return state | {"state": "idle", "message": None}
        return state

    async def begin(self, version, *, approved_release, install_method):
        if self.handoff is None or not getattr(
            self.app.state, "request_shutdown", None
        ):
            raise UpdateError("This installation has no managed update launcher.")
        if self.task and not self.task.done():
            raise UpdateError("An update is already running.")
        saved_identity = identity(self.store.root)
        await self.installer.start(
            version, approved_release=approved_release, install_method=install_method
        )
        self.failure = None
        self.task = asyncio.create_task(self._finish(version, saved_identity))

    async def cancel(self):
        if self.draining:
            raise UpdateError("Menagerie is already preparing to restart.")
        if self.task and not self.task.done():
            await self.installer.cancel()
            await self.task

    def _busy(self):
        return (
            self.admitted
            or self.manager.waiting
            or any(self.manager.inflight.values())
            or any(not task.done() for task in self.jobs.download_tasks.values())
            or any(
                job["state"] in {"QUEUED", "RUNNING", "STOPPING"}
                for job in self.store.list("job")
            )
        )

    async def _finish(self, version, saved_identity):
        try:
            await self.installer.task
            snapshot = self.installer.snapshot()
            if snapshot["state"] != "ready":
                record(self.store.root, snapshot["state"], version, snapshot["message"])
                return
            self.draining = True
            async with asyncio.timeout(300):
                while True:
                    if identity(self.store.root) != saved_identity:
                        raise UpdateError(
                            "The registry changed. No update was installed."
                        )
                    if not self._busy():
                        break
                    await asyncio.sleep(0.25)
            record(self.store.root, "restarting", version)
            if hasattr(self.handoff, "send_native"):
                await self.handoff.send_native(version, saved_identity)
            else:
                self.handoff.sendall(
                    json.dumps(
                        {"version": version, "identity": saved_identity}
                    ).encode()
                )
            self.manager.stopping = True
            self.app.state.request_shutdown()
        except (OSError, TimeoutError, UpdateError, sqlite3.Error) as error:
            self.draining = False
            message = (
                str(error)
                if isinstance(error, UpdateError)
                else "Menagerie could not finish preparing to restart. No update was installed."
            )
            self.failure = {"state": "failed", "version": version, "message": message}
            log.warning("App update did not reach handoff", exc_info=True)
            try:
                record(self.store.root, "failed", version, message)
            except (OSError, UpdateError):
                log.exception("Could not save app update failure status")
