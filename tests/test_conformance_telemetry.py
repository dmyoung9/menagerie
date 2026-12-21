"""Tests for conformance harness fake telemetry."""

import unittest
from unittest.mock import MagicMock

from controlplane.conformance.fake_telemetry import FakeTelemetry


class FakeTelemetryTests(unittest.TestCase):
    def test_patch_returns_fixture_and_monkeypatches(self):
        telemetry = FakeTelemetry()
        monkeypatch = MagicMock()
        with telemetry.patch(monkeypatch) as fixture:
            self.assertIs(fixture, telemetry)
        monkeypatch.setattr.assert_called_once()

    def test_record_sample_captures_snapshot(self):
        clock_value = [0.0]

        def clock():
            return clock_value[0]

        telemetry = FakeTelemetry(clock=clock)

        snapshot = telemetry.record_sample()
        self.assertIn("ts", snapshot)
        self.assertEqual(snapshot["cpu_count"], 4)
        self.assertEqual(len(telemetry.get_samples()), 1)

    def test_errors_accumulate(self):
        telemetry = FakeTelemetry()
        telemetry.add_error("gpu error")
        telemetry.add_error("disk error")
        self.assertEqual(telemetry.error_count(), 2)

    def test_samples_are_independent(self):
        telemetry = FakeTelemetry()
        telemetry.record_sample()
        telemetry.add_error("test")
        telemetry.record_sample()

        samples = telemetry.get_samples()
        self.assertEqual(len(samples), 2)
        self.assertEqual(samples[0]["errors"], [])
        self.assertEqual(samples[1]["errors"], ["test"])

    def test_clock_is_callable(self):
        counter = [0]

        def clock():
            return counter[0]

        telemetry = FakeTelemetry(clock=clock)
        telemetry.record_sample()
        counter[0] = 100
        telemetry.record_sample()

        samples = telemetry.get_samples()
        self.assertNotEqual(samples[0]["ts"], samples[1]["ts"])
