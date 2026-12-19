"""Synthetic failure controls for the shared conformance harness."""

import socket
import unittest
import unittest.mock
from pathlib import Path

from conformance_case import Case, faults


def _cleanup_boom():
    """Raise inside stack close to exercise cleanup-failure path without spawning a child."""
    raise RuntimeError("cleanup boom")


class ConformanceCaseTests(unittest.TestCase):
    def test_multiple_failures_are_stable(self):
        self.assertEqual(
            faults({12, 4}, {10, 8}, {9: 0, 7: 4, 1: 20, 2: 5}, 10, 5),
            [
                "request:4",
                "request:12",
                "child:8",
                "child:10",
                "cancellation:7",
                "cancellation:9",
            ],
        )

    def test_request_leak_and_second_run(self):
        for _ in range(2):
            with self.assertRaisesRegex(AssertionError, "request:1"):
                with Case(lambda: 0, 5) as case:
                    case.requests.add(1)
                    (Path(case.env["HOME"]) / "state").write_text("synthetic")
                    with socket.socket() as duplicate, self.assertRaises(OSError):
                        duplicate.bind(case.address)
            self.assertFalse(case.root.exists())
            with socket.socket() as fresh:
                fresh.bind(case.address)

    def test_child_leak_reported_then_reaped(self):
        with self.assertRaisesRegex(AssertionError, "child:"):
            with Case(lambda: 0, 5) as case:
                child = case.fake_child()
        self.assertIsNotNone(child.poll())
        self.assertFalse(case.root.exists())

    def test_repeated_acknowledgment_cannot_extend_deadline(self):
        now = 0
        with self.assertRaisesRegex(AssertionError, "cancellation:3"):
            with Case(lambda: now, 5) as case:
                case.requests.add(3)
                case.acknowledge_stop(3)
                now = 6
                case.acknowledge_stop(3)

    def test_completed_before_exit(self):
        with Case(lambda: 0, 5) as case:
            case.requests.add(1)
            case.acknowledge_stop(1)
            case.complete(1)

    def test_cleanup_preserves_original_exception(self):
        with self.assertRaisesRegex(ValueError, "fixture") as caught:
            with Case(lambda: 0, 5) as case:
                case.requests.add(2)
                raise ValueError("fixture")
        self.assertEqual(caught.exception.__notes__, ["leaks: request:2"])
        self.assertFalse(case.root.exists())

    def test_complete_unknown_request_raises_value_error(self):
        with Case(lambda: 0, 5) as case:
            with self.assertRaisesRegex(ValueError, r"unknown request: 42"):
                case.complete(42)

    def test_acknowledge_stop_unknown_request_raises_value_error(self):
        with Case(lambda: 0, 5) as case:
            with self.assertRaisesRegex(ValueError, "unknown request"):
                case.acknowledge_stop(42)

    def test_cleanup_failure_does_not_hide_leak_report(self):
        """Regression: when body exits cleanly with leaks and cleanup raises,
        the leak message must survive in the final AssertionError."""
        with unittest.mock.patch.object(
            Case,
            "_reap",
            _cleanup_boom,
        ):
            with self.assertRaisesRegex(AssertionError, "leaks: request:1") as caught:
                with Case(lambda: 0, 5) as case:
                    case.requests.add(1)
                    case.stack.callback(_cleanup_boom)
            # The leak message must be present; the cleanup note should also
            # be attached as a note (not replace the leak message).
            self.assertEqual(
                caught.exception.__notes__,
                ["cleanup failed: RuntimeError: cleanup boom"],
            )
