"""Tests for conformance harness drivers."""

import unittest

from controlplane.conformance.drivers import (
    ComparisonResult,
    DriverConfig,
    DriverResult,
    compare_results,
)


class ComparisonResultTests(unittest.TestCase):
    def test_comparison_preserves_results(self):
        left = DriverResult(
            success=True,
            startup_ms=100,
            peak_rss=200,
            idle_rss=100,
            throughput_p50=10,
            throughput_p95=20,
            gateway_overhead=5,
            engine_throughput={},
            leaks=[],
        )
        right = DriverResult(
            success=True,
            startup_ms=105,
            peak_rss=210,
            idle_rss=105,
            throughput_p50=11,
            throughput_p95=22,
            gateway_overhead=6,
            engine_throughput={},
            leaks=[],
        )

        result = ComparisonResult(
            left=left,
            right=right,
            tests_passed=["startup_parity"],
            tests_failed=[],
        )

        self.assertEqual(result.left.startup_ms, 100)
        self.assertEqual(result.right.startup_ms, 105)
        self.assertIn("startup_parity", result.tests_passed)


class CompareResultsTests(unittest.TestCase):
    def test_startup_parity_within_tolerance(self):
        left = DriverResult(
            success=True,
            startup_ms=100,
            peak_rss=0,
            idle_rss=0,
            throughput_p50=0,
            throughput_p95=0,
            gateway_overhead=0,
            engine_throughput={},
            leaks=[],
        )
        right = DriverResult(
            success=True,
            startup_ms=105,
            peak_rss=0,
            idle_rss=0,
            throughput_p50=0,
            throughput_p95=0,
            gateway_overhead=0,
            engine_throughput={},
            leaks=[],
        )

        result = compare_results(left, right)
        self.assertIn("startup_parity", result.tests_passed)
        self.assertEqual(len(result.tests_failed), 0)

    def test_startup_parity_exceeds_tolerance(self):
        left = DriverResult(
            success=True,
            startup_ms=100,
            peak_rss=0,
            idle_rss=0,
            throughput_p50=0,
            throughput_p95=0,
            gateway_overhead=0,
            engine_throughput={},
            leaks=[],
        )
        right = DriverResult(
            success=True,
            startup_ms=200,
            peak_rss=0,
            idle_rss=0,
            throughput_p50=0,
            throughput_p95=0,
            gateway_overhead=0,
            engine_throughput={},
            leaks=[],
        )

        result = compare_results(left, right)
        self.assertIn("startup_parity", result.tests_failed)
        self.assertIn("gateway_overhead_parity", result.tests_passed)

    def test_gateway_overhead_parity(self):
        left = DriverResult(
            success=True,
            startup_ms=0,
            peak_rss=0,
            idle_rss=0,
            throughput_p50=0,
            throughput_p95=0,
            gateway_overhead=10,
            engine_throughput={},
            leaks=[],
        )
        right = DriverResult(
            success=True,
            startup_ms=0,
            peak_rss=0,
            idle_rss=0,
            throughput_p50=0,
            throughput_p95=0,
            gateway_overhead=12,
            engine_throughput={},
            leaks=[],
        )

        result = compare_results(left, right)
        self.assertIn("gateway_overhead_parity", result.tests_passed)


class DriverConfigTests(unittest.TestCase):
    def test_default_values(self):
        config = DriverConfig()
        self.assertEqual(config.slow_factor, 1.0)
        self.assertEqual(config.stall_after_tokens, 0)
        self.assertEqual(config.drop_connections, 0)
        self.assertEqual(config.initial_delay_ms, 0)
        self.assertEqual(config.concurrent_requests, 1)

    def test_custom_values(self):
        config = DriverConfig(
            slow_factor=5.0,
            stall_after_tokens=100,
            concurrent_requests=10,
        )
        self.assertEqual(config.slow_factor, 5.0)
        self.assertEqual(config.stall_after_tokens, 100)
        self.assertEqual(config.concurrent_requests, 10)
