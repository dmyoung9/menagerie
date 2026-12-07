"""Bound and coalesce read-only dashboard snapshots under storage pressure."""

import asyncio
from dataclasses import dataclass

from fastapi import HTTPException


@dataclass
class _Slot:
    value: object = None
    task: asyncio.Task | None = None


class DashboardReads:
    def __init__(self, budget=0.075):
        self.budget = budget
        self.slots = {}

    async def get(self, key, read):
        slot = self.slots.setdefault(key, _Slot())
        if slot.task is None or slot.task.done():

            async def load():
                value = await asyncio.to_thread(read)
                slot.value = value
                return value

            slot.task = asyncio.create_task(load())
            # A client may time out before SQLite finishes. Observe late errors
            # and keep only one in-flight read per slice instead of piling up.
            slot.task.add_done_callback(
                lambda task: None if task.cancelled() else task.exception()
            )
        try:
            return await asyncio.wait_for(asyncio.shield(slot.task), self.budget), False
        except TimeoutError:
            if slot.value is not None:
                return slot.value, True
            raise HTTPException(
                503, "Dashboard storage is busy; retry shortly"
            ) from None
