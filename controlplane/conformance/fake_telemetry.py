"""Conformance harness: fake telemetry for reproducible measurements."""

import time
from contextlib import contextmanager
from typing import Callable


class FakeTelemetry:
    """Deterministic telemetry snapshot for conformance checks."""

    def __init__(self, clock=None):
        self._clock = clock or time.monotonic
        self._samples = []
        self._errors = []
        self._gpu_process_attribution = False

    @contextmanager
    def patch(self, monkeypatch):
        sample = self
        monkeypatch.setattr(
            "controlplane.telemetry.sample",
            lambda: {
                "ts": self._clock(),
                "cpu_count": 4,
                "cpu_percent": 0,
                "ram_total_mib": 16000,
                "ram_available_mib": 14000,
                "gpus": [],
                "processes": [],
                "errors": list(self._errors),
                "gpu_process_attribution": self._gpu_process_attribution,
            },
        )
        yield sample

    def record_sample(self):
        snapshot = {
            "ts": self._clock(),
            "cpu_count": 4,
            "cpu_percent": 0,
            "ram_total_mib": 16000,
            "ram_available_mib": 14000,
            "gpus": [],
            "processes": [],
            "errors": list(self._errors),
        }
        self._samples.append(snapshot)
        return snapshot

    def add_error(self, error):
        self._errors.append(error)

    def get_samples(self):
        return list(self._samples)

    def error_count(self):
        return len(self._errors)
