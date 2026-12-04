"""Bounded aggregate expert-selection observations from an opted-in runtime."""

import json
import math
import re
import time
from collections import OrderedDict


def _integer(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def sanitize(value):
    """Accept selection counts only. Never retain token IDs, prompts or weights."""
    if not isinstance(value, dict):
        return None
    steps, experts, top = (
        value.get(key) for key in ("sampled_steps", "experts_per_layer", "top_k")
    )
    if not (
        _integer(steps, 1, 128)
        and _integer(experts, 2, 512)
        and _integer(top, 1, min(32, experts))
    ):
        return None
    taken = value.get("captured_at")
    if (
        type(taken) not in (int, float)
        or not 0 < taken < 4e9
        or not math.isfinite(taken)
    ):
        return None
    layers = value.get("layers")
    if not isinstance(layers, list) or not 1 <= len(layers) <= 128:
        return None
    result = []
    layer_ids = set()
    for layer in layers:
        if not isinstance(layer, dict):
            return None
        layer_id, counts = layer.get("layer"), layer.get("counts")
        if (
            not _integer(layer_id, 0, 255)
            or layer_id in layer_ids
            or not isinstance(counts, list)
            or not top <= len(counts) <= experts
        ):
            return None
        layer_ids.add(layer_id)
        verified = []
        seen = set()
        for pair in counts:
            if (
                not isinstance(pair, list)
                or len(pair) != 2
                or not _integer(pair[0], 0, experts - 1)
                or pair[0] in seen
                or not _integer(pair[1], 1, steps)
            ):
                return None
            seen.add(pair[0])
            verified.append([pair[0], pair[1]])
        if sum(pair[1] for pair in verified) != steps * top:
            return None
        result.append({"layer": layer_id, "counts": verified})
    return {
        "captured_at": taken,
        "sampled_steps": steps,
        "experts_per_layer": experts,
        "top_k": top,
        "layers": sorted(result, key=lambda layer: layer["layer"]),
    }


# Only consume a numeric report from an identified native worker. Scope it to
# this router capture stream; old process generations must never be reused.
_MARKER = re.compile(r"^\[\s*(\d{1,5})\]\s+MENAGERIE_EXPERT_V1 ")


class WorkerReports:
    def __init__(self):
        self._reports = OrderedDict()

    def feed(self, line):
        if not (match := _MARKER.match(line)):
            return False
        if len(line) > 16000:
            return True
        port = int(match[1])
        if not 1 <= port <= 65535:
            return True
        try:
            value = json.loads(line[match.end() :])
        except (ValueError, RecursionError):
            return True
        report = sanitize(value)
        if report is None:
            return True
        now = time.time()
        if not 0 <= now - report["captured_at"] <= 8:
            return True
        previous = self._reports.get(port)
        if previous is not None and report["captured_at"] < previous["captured_at"]:
            return True
        self._reports[port] = report
        self._reports.move_to_end(port)
        if len(self._reports) > 128:
            self._reports.popitem(last=False)
        return True

    def recent(self, port, now=None):
        report = self._reports.get(port)
        if report is None:
            return None
        now = time.time() if now is None else now
        return report if 0 <= now - report["captured_at"] <= 8 else None

    def clear(self, port):
        self._reports.pop(port, None)
