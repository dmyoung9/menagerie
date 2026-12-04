"""Bounded, ephemeral measurements for a model's short live decode trend."""

import math
import time
from collections import OrderedDict, deque

WINDOW = 60
MAX_MODELS = 256
GAP_SECONDS = 5


class DecodeTrends:
    def __init__(self):
        self.models = OrderedDict()
        self.completed = set()

    def add(self, ident, ts, rate, source):
        if not (
            type(rate) in (int, float)
            and math.isfinite(rate)
            and rate > 0
            and math.isfinite(ts)
        ):
            return
        points = self.models.setdefault(ident, deque(maxlen=WINDOW + 1))
        last = points[-1] if points else None
        interrupted = ident in self.completed
        if last and ts < last["ts"]:
            return
        if (
            last
            and not interrupted
            and source == "slots"
            and last["source"] == "stream"
            and ts - last["ts"] <= GAP_SECONDS
        ):
            return
        segment = last["segment"] if last else 0
        if last and (interrupted or ts - last["ts"] > GAP_SECONDS):
            segment += 1
        point = {"ts": ts, "rate": rate, "segment": segment, "source": source}
        if last and int(last["ts"]) == int(ts) and not interrupted:
            points[-1] = point
        else:
            points.append(point)
        self.completed.discard(ident)
        self.models.move_to_end(ident)
        if len(self.models) > MAX_MODELS:
            old, _ = self.models.popitem(last=False)
            self.completed.discard(old)

    def idle(self, ident):
        if ident in self.models:
            self.completed.add(ident)

    def recent(self, ident, now=None):
        now = time.time() if now is None else now
        return [
            {key: point[key] for key in ("ts", "rate", "segment")}
            for point in self.models.get(ident, ())
            if 0 <= now - point["ts"] <= WINDOW
        ]
