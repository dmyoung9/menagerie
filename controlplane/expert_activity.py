"""Bounded aggregate expert-selection observations from an opted-in runtime."""

import json
import math
import re
import time
from collections import OrderedDict

OPTION = "menagerie-expert-activity"
ALIASES_ENV = "MENAGERIE_EXPERT_ALIASES"


# block_count, leading dense blocks, routed end (exclusive), experts, picks, opt-in capability
_LAYOUTS = {
    "qwen35moe": (41, 0, 40, 256, 8, None),
    "lfm2moe": (24, 2, 24, 32, 4, "menagerie-expert-lfm2moe"),
    "gpt-oss": (24, 0, 24, 32, 4, "menagerie-expert-gpt-oss"),
}


def layout(artifact, flags):
    """Match the inspected GGUF header with the runtime's supported capture paths."""
    arch = artifact.get("architecture")
    meta = artifact.get("metadata") or {}
    if arch not in _LAYOUTS:
        return None
    blocks, first, end, experts, picks, capability = _LAYOUTS[arch]
    if capability is not None and capability not in flags:
        return None
    if (
        meta.get(f"{arch}.block_count") == blocks
        and meta.get(f"{arch}.expert_count") == experts
        and meta.get(f"{arch}.expert_used_count") == picks
        and meta.get(f"{arch}.leading_dense_block_count", 0) == first
    ):
        return first, end, experts, picks
    return None


def enabled(profile, artifact, caps):
    """Only qualified, single-slot MoE workers are sampled by default."""
    config = profile.get("config", {})
    return (
        config.get(OPTION, True) is True
        and config.get("parallel") == 1
        and caps.get("mechanisms", {}).get("expert_activity", False)
        and layout(artifact, caps.get("flags", [])) is not None
    )


def matches(report, expected):
    if not report or expected is None:
        return False
    first, end, experts, picks = expected
    return (
        report["experts_per_layer"] == experts
        and report["top_k"] == picks
        and [layer["layer"] for layer in report["layers"]] == list(range(first, end))
    )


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


_LOG_LIMIT = 16 * 1024
_REPORT_LIMIT = 96 * 1024


class RuntimeLines:
    """Bound the log stream without leaking oversized telemetry fragments."""

    def __init__(self):
        self.pending = b""
        self.discarding = False

    def feed(self, chunk):
        self.pending += chunk
        while self.pending:
            end = self.pending.find(b"\n")
            if self.discarding:
                self.pending = self.pending[end + 1 :] if end >= 0 else b""
                self.discarding = end < 0
                continue
            tagged = _MARKER.match(self.pending[:64].decode(errors="replace"))
            limit = _REPORT_LIMIT if tagged else _LOG_LIMIT
            if end >= 0 and end <= limit:
                line, self.pending = self.pending[:end], self.pending[end + 1 :]
                yield line
            elif len(self.pending) > limit:
                if tagged:
                    self.discarding = True
                else:
                    line, self.pending = self.pending[:limit], self.pending[limit:]
                    yield line
            else:
                break

    def finish(self):
        if not self.discarding and self.pending:
            yield self.pending
        self.pending = b""


class WorkerReports:
    def __init__(self):
        self._reports = OrderedDict()
        self._workers = OrderedDict()
        self.serial = 0

    def feed(self, line):
        if not (match := _MARKER.match(line)):
            return False
        if len(line) > _REPORT_LIMIT:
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
        self.serial += 1
        if len(self._reports) > 128:
            self._reports.popitem(last=False)
        return True

    def recent(self, port, now=None):
        report = self._reports.get(port)
        if report is None:
            return None
        now = time.time() if now is None else now
        return report if 0 <= now - report["captured_at"] <= 8 else None

    def for_model(self, alias, port, *, resident, now=None, observed=None):
        """Only surface reports from the current observed residency.

        A sleeping worker can wake on the same port. Keep a per-model time
        barrier through that transition, including for late log delivery.
        """
        now = time.time() if now is None else now
        previous = self._workers.get(alias)
        previous_port, cutoff, prior = (
            previous if previous is not None else (None, None, None)
        )
        if observed is not None and prior is not None and observed < prior:
            # Concurrent /models reads may finish out of arrival order.
            return None
        if not resident or port is None:
            if previous_port is not None:
                self._reports.pop(previous_port, None)
            port, cutoff = None, now
        elif previous_port is not None and previous_port != port:
            self._reports.pop(previous_port, None)
        self._workers[alias] = (
            port,
            cutoff,
            observed if observed is not None else prior,
        )
        self._workers.move_to_end(alias)
        if len(self._workers) > 128:
            self._workers.popitem(last=False)
        sample = self._reports.get(port)
        if sample is not None and (cutoff is None or sample["captured_at"] > cutoff):
            # Keep the last recorded view stable while the same worker is
            # resident. The UI determines whether this timestamp is still live.
            return sample
        return None
