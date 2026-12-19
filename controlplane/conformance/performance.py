"""Conformance harness: performance measurement and statistical recording.

Records startup time, RSS, throughput, p50/p95 under concurrent traffic,
and distinguishes gateway overhead from engine throughput.
"""

import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from statistics import median


@dataclass
class Measurement:
    """A single timing measurement."""

    name: str
    start: float
    end: float = 0.0
    extra: dict = field(default_factory=dict)

    @property
    def duration_ms(self):
        return (self.end - self.start) * 1000


class PerformanceProfile:
    """Collect and summarize performance measurements."""

    def __init__(self, clock=None):
        self._clock = clock or time.monotonic
        self.measurements = []
        self.rss_snapshots = []
        self.concurrent_samples = []

    @contextmanager
    def record(self, name, extra=None):
        """Context manager to record a named timing measurement."""
        start = self._clock()
        m = Measurement(name=name, start=start, extra=extra or {})
        self.measurements.append(m)
        yield m

    def finish(self, name):
        """Finish a measurement by name (finds the latest unfinalized)."""
        for m in self.measurements:
            if m.end == 0:
                m.end = self._clock()
                return

    def sample_rss(self, rss_mib):
        """Record an RSS snapshot in MiB."""
        self.rss_snapshots.append(rss_mib)

    def add_concurrent_sample(self, **kwargs):
        """Record a concurrent traffic sample."""
        self.concurrent_samples.append(kwargs)

    @property
    def startup_ms(self):
        for m in reversed(self.measurements):
            if m.name == "startup":
                return m.duration_ms
        return None

    @property
    def peak_rss_mib(self):
        return max(self.rss_snapshots) if self.rss_snapshots else None

    @property
    def idle_rss_mib(self):
        return min(self.rss_snapshots) if self.rss_snapshots else None

    def throughput_percentiles(self):
        if not self.concurrent_samples:
            return {"p50": None, "p95": None}
        rates = [s.get("rate", 0) for s in self.concurrent_samples]
        p50 = median(rates) if rates else None
        p95 = (
            sorted(rates)[int(len(rates) * 0.95)] if len(rates) >= 20 else None
        )
        return {"p50": p50, "p95": p95}

    def gateway_overhead_ms(self):
        gateway_times = [
            m.duration_ms for m in self.measurements if m.name == "gateway"
        ]
        return median(gateway_times) if gateway_times else None

    def engine_throughput(self):
        throughput_data = {
            s.get("request_id"): s.get("engine_rate", 0)
            for s in self.concurrent_samples
            if "engine_rate" in s
        }
        rates = list(throughput_data.values())
        if not rates:
            return {"median": None, "p95": None}
        sorted_rates = sorted(rates)
        median_rate = median(sorted_rates)
        p95_idx = max(1, int(len(sorted_rates) * 0.95))
        p95_rate = sorted_rates[min(p95_idx, len(sorted_rates) - 1)]
        return {
            "median": round(median_rate, 2),
            "p95": round(p95_rate, 2),
            "n": len(rates),
        }

    def report(self):
        return {
            "startup_ms": self.startup_ms,
            "peak_rss_mib": self.peak_rss_mib,
            "idle_rss_mib": self.idle_rss_mib,
            "throughput_percentiles": self.throughput_percentiles(),
            "gateway_overhead_ms": self.gateway_overhead_ms(),
            "engine_throughput": self.engine_throughput(),
            "concurrent_samples": len(self.concurrent_samples),
        }


def concurrent_traffic_clock():
    return time.monotonic


def baseline_report(profile):
    report = profile.report()

    def fmt(val):
        if val is None:
            return "n/a"
        return f"{val:.1f}" if isinstance(val, float) else val

    tp = report["throughput_percentiles"]
    et = report["engine_throughput"]

    lines = [
        "Conformance Baseline",
        "===================",
        f"Startup: {fmt(report['startup_ms'])} ms",
        f"Peak RSS: {fmt(report['peak_rss_mib'])} MiB",
        f"Idle RSS: {fmt(report['idle_rss_mib'])} MiB",
        f"Gateway overhead: {fmt(report['gateway_overhead_ms'])} ms",
        f"Throughput p50: {fmt(tp['p50'])} req/s",
        f"Throughput p95: {fmt(tp['p95'])} req/s",
        f"Engine median: {fmt(et.get('median'))} req/s",
        f"Engine p95: {fmt(et.get('p95'))} req/s",
        f"Engine n: {et.get('n')}",
    ]
    return "\n".join(lines)
