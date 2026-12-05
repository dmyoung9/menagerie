"""Coalesced in-process signals for the open deployment view, not an event log."""

import asyncio
from collections import defaultdict
from contextlib import contextmanager


class Subscription:
    def __init__(self):
        self.wake = asyncio.Event()
        self.dirty = set()

    def notify(self, kind):
        self.dirty.add(kind)
        self.wake.set()

    def drain(self):
        dirty, self.dirty = self.dirty, set()
        self.wake.clear()
        return dirty


class LiveFeed:
    def __init__(self, limit=32):
        self.limit = limit
        self.count = 0
        self.subscribers = defaultdict(set)
        self.observations = {}

    @contextmanager
    def subscribe(self, ident):
        if self.count >= self.limit:
            yield None
            return
        subscription = Subscription()
        self.subscribers[ident].add(subscription)
        self.count += 1
        try:
            yield subscription
        finally:
            self.count -= 1
            group = self.subscribers[ident]
            group.remove(subscription)
            if not group:
                self.subscribers.pop(ident)
                self.observations.pop(ident, None)

    def watching(self, ident):
        return ident in self.subscribers

    def latest_observation(self, ident, fallback):
        saved = self.observations.get(ident)
        return saved[1] if saved is not None else fallback

    def observe(self, ident, read_started, residency=None, activity=None):
        if not self.watching(ident):
            return
        old = self.observations.get(ident)
        if old is None or read_started >= old[0]:
            self.observations[ident] = (
                read_started,
                {"residency": residency, "expert_activity": activity},
            )
            self.notify(ident)

    def notify(self, ident, kind="rate"):
        for subscription in self.subscribers.get(ident, ()):
            subscription.notify(kind)
