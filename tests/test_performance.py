"""Tests for conformance harness performance measurement."""

import unittest

from controlplane.conformance.performance import (
    Measurement,
    PerformanceProfile,
    baseline_report,
)


class PerformanceProfileTests(unittest.TestCase):
    def test_record_tracks_duration(self):
        counter = [0.0]

        def clock():
            return counter[0]

        profile = PerformanceProfile(clock=clock)

        with profile.record("test"):
            counter[0] = 0.5
        profile.finish("test")

        m = [m for m in profile.measurements if m.name == "test"][0]
        self.assertAlmostEqual(m.duration_ms, 500.0)

    def test_sample_rss(self):
        profile = PerformanceProfile()
        profile.sample_rss(100)
        profile.sample_rss(250)
        profile.sample_rss(50)

        self.assertEqual(profile.peak_rss_mib, 250)
        self.assertEqual(profile.idle_rss_mib, 50)

    def test_throughput_percentiles(self):
        profile = PerformanceProfile()
        for i in range(10):
            profile.add_concurrent_sample(rate=i)

        percentiles = profile.throughput_percentiles()
        self.assertIsNotNone(percentiles["p50"])

    def test_gateway_overhead_median(self):
        counter = [0.0]

        def clock():
            return counter[0]

        profile = PerformanceProfile(clock=clock)
        for _ in range(5):
            with profile.record("gateway"):
                pass
        profile.finish("gateway")

        gateway_times = [
            m.duration_ms for m in profile.measurements if m.name == "gateway"
        ]
        self.assertEqual(gateway_times, [0] * 5)
        self.assertEqual(profile.gateway_overhead_ms(), 0)

    def test_engine_throughput(self):
        profile = PerformanceProfile()
        for i in range(10):
            profile.add_concurrent_sample(request_id=i, engine_rate=100 + i * 10)

        result = profile.engine_throughput()
        self.assertEqual(result["n"], 10)
        self.assertIsNotNone(result["median"])

    def test_report_structure(self):
        profile = PerformanceProfile()
        profile.sample_rss(100)
        profile.sample_rss(200)
        profile.add_concurrent_sample(request_id=1, rate=10)

        report = profile.report()
        self.assertIn("startup_ms", report)
        self.assertIn("peak_rss_mib", report)
        self.assertIn("throughput_percentiles", report)
        self.assertIn("engine_throughput", report)
        self.assertEqual(report["peak_rss_mib"], 200)

    def test_baseline_report_format(self):
        profile = PerformanceProfile()
        profile.sample_rss(100)
        profile.sample_rss(250)
        report = baseline_report(profile)

        self.assertIn("Conformance Baseline", report)
        self.assertIn("Peak RSS:", report)
        self.assertIn("Idle RSS:", report)


class MeasurementTests(unittest.TestCase):
    def test_duration_ms_calculation(self):
        m = Measurement(name="test", start=1.0, end=2.0)
        self.assertEqual(m.duration_ms, 1000.0)

    def test_empty_extra(self):
        m = Measurement(name="test", start=0, end=1)
        self.assertEqual(m.extra, {})
