"""Tests for conformance harness stream controls."""

import socket
import threading
import time
import unittest

from controlplane.conformance.stream_controls import (
    DisconnectionSimulator,
    StalledStreamServer,
    stalled_stream_server,
)


class StalledStreamServerTests(unittest.TestCase):
    def test_serve_yields_url(self):
        server = stalled_stream_server(clock=time.monotonic)
        with server.serve() as url:
            self.assertTrue(url.startswith("http://127.0.0.1:"))
            # Verify the server is running
            with socket.socket() as s:
                port = int(url.split(":")[-1])
                s.connect(("127.0.0.1", port))
                s.close()

    def test_tokens_not_sent_without_request(self):
        clock = time.monotonic
        server = StalledStreamServer(stall_after_tokens=5, clock=clock)
        with server.serve():
            pass
        self.assertEqual(server.tokens_sent, 0)

    def test_initial_delay_doesnt_crash(self):
        clock = time.monotonic
        server = StalledStreamServer(clock=clock, initial_delay_ms=10)
        with server.serve():
            pass


class DisconnectionSimulatorTests(unittest.TestCase):
    def test_drops_track_count(self):
        sim = DisconnectionSimulator()
        with sim.simulate(1000, 500):
            pass
        self.assertEqual(sim.drops, 1)

    def test_multiple_simulations_accumulate(self):
        sim = DisconnectionSimulator()
        with sim.simulate(1000, 500):
            pass
        with sim.simulate(2000, 1000):
            pass
        self.assertEqual(sim.drops, 2)

    def test_simulate_yields_self(self):
        sim = DisconnectionSimulator()
        with sim.simulate(1000, 500) as ctx:
            self.assertIs(ctx, sim)
