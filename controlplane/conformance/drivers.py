"""Conformance harness: driver modules for exercising public interfaces.

Provides concrete test drivers that exercise the Python implementation's
public interfaces (CLI, API, daemon lifecycle) through the conformance
harness, answering the same behavioral tests through each implementation.
"""

import asyncio
import subprocess
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from scripts.check_support import isolated_environment

from .performance import PerformanceProfile


@dataclass
class DriverConfig:
    """Configuration for a conformance driver."""

    slow_factor: float = 1.0
    stall_after_tokens: int = 0
    drop_connections: int = 0
    fail_after_bytes: int | None = None
    initial_delay_ms: int = 0
    concurrent_requests: int = 1


class DriverResult:
    """Result from a driver run."""

    def __init__(
        self,
        success: bool,
        startup_ms: float,
        peak_rss: float,
        idle_rss: float,
        throughput_p50: float,
        throughput_p95: float,
        gateway_overhead: float,
        engine_throughput: dict,
        leaks: list[str],
    ):
        self.success = success
        self.startup_ms = startup_ms
        self.peak_rss = peak_rss
        self.idle_rss = idle_rss
        self.throughput_p50 = throughput_p50
        self.throughput_p95 = throughput_p95
        self.gateway_overhead = gateway_overhead
        self.engine_throughput = engine_throughput
        self.leaks = leaks


class LifecycleDriver:
    """Driver for testing daemon lifecycle through the conformance harness.

    Exercises the daemon's start, stop, restart, and cancellation paths
    using isolated processes and the conformance case harness.
    """

    def __init__(
        self,
        config: DriverConfig | None = None,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._config = config or DriverConfig()
        self._clock = clock

    @contextmanager
    def run(self, conformance_case, daemon_command, gateway_port, model_alias):
        """Run the daemon under conformance control."""
        profile = PerformanceProfile(clock=self._clock)

        with conformance_case as case:
            env = isolated_environment(case.root)
            env["MENAGERIE_GATEWAY_PORT"] = str(gateway_port)

            with profile.record("startup"):
                process = subprocess.Popen(
                    daemon_command,
                    cwd=case.root,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                case.children[process.pid] = process
                case.stack.callback(case._reap, process)

            import httpx

            import httpx
            with profile.record("gateway"):
                response = httpx.post(
                    f"http://127.0.0.1:{gateway_port}/v1/chat/completions",
                    json={
                        "model": model_alias,
                        "messages": [{"role": "user", "content": "Say hello."}],
                        "max_tokens": 10,
                    },
                    timeout=30,
                )
                response.raise_for_status()

            result = DriverResult(
                success=True,
                startup_ms=profile.startup_ms,
                peak_rss=profile.peak_rss_mib,
                idle_rss=profile.idle_rss_mib,
                throughput_p50=0,
                throughput_p95=0,
                gateway_overhead=profile.gateway_overhead_ms(),
                engine_throughput=profile.engine_throughput(),
                leaks=[],
            )
            case.acknowledge_stop("daemon")
            process.wait(timeout=10)

            yield result

    @contextmanager
    def fake_server(self):
        """Yield a fake HTTP server URL for gateway tests."""
        from .stream_controls import StalledStreamServer

        server = StalledStreamServer(
            stall_after_tokens=self._config.stall_after_tokens,
            drop_connections=self._config.drop_connections,
            initial_delay_ms=self._config.initial_delay_ms,
            clock=self._clock,
        )
        with server.serve():
            yield server.url


class ConcurrentDriver:
    """Driver for testing concurrent traffic through the conformance harness.

    Exercises multiple concurrent requests against the daemon and records
    p50/p95 throughput percentiles.
    """

    def __init__(
        self,
        config: DriverConfig | None = None,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._config = config or DriverConfig()
        self._clock = clock

    async def run(self, gateway_url, model_alias, requests):
        """Run concurrent requests and return measurements."""
        profile = PerformanceProfile(clock=self._clock)

        async def request(request_id):
            import httpx

            async with httpx.AsyncClient(
                base_url=gateway_url, trust_env=False, timeout=30
            ) as client:
                start = self._clock()
                response = await client.post(
                    "/v1/chat/completions",
                    json={
                        "model": model_alias,
                        "messages": [{"role": "user", "content": "Say word."}],
                        "max_tokens": 8,
                    },
                )
                response.raise_for_status()
                end = self._clock()
                elapsed_ms = (end - start) * 1000

                profile.add_concurrent_sample(
                    request_id=request_id,
                    latency_ms=elapsed_ms,
                    rate=1000 / elapsed_ms if elapsed_ms > 0 else 0,
                    engine_rate=1000 / elapsed_ms if elapsed_ms > 0 else 0,
                )

        tasks = [asyncio.create_task(request(i)) for i in range(requests)]
        await asyncio.gather(*tasks)

        return profile


class DownloadDriver:
    """Driver for testing download resilience through the conformance harness.

    Exercises model download with controllable slow disk, network drops,
    and partial failures.
    """

    def __init__(
        self,
        config: DriverConfig | None = None,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._config = config or DriverConfig()
        self._clock = clock

    @contextmanager
    def run(self, conformance_case, download_url, target_path):
        """Run a download under controlled conditions."""
        import httpx
        profile = PerformanceProfile(clock=self._clock)

        with conformance_case as case:
            with profile.record("download"):
                try:
                    response = httpx.get(
                        f"{download_url}/model.bin",
                        timeout=300,
                    )
                    target_path.write_bytes(response.content)
                except Exception:
                    result = DriverResult(
                        success=False,
                        startup_ms=0,
                        peak_rss=0,
                        idle_rss=0,
                        throughput_p50=0,
                        throughput_p95=0,
                        gateway_overhead=0,
                        engine_throughput={},
                        leaks=[],
                    )
                    yield result
                    return

            result = DriverResult(
                success=True,
                startup_ms=profile.startup_ms,
                peak_rss=profile.peak_rss_mib,
                idle_rss=profile.idle_rss_mib,
                throughput_p50=0,
                throughput_p95=0,
                gateway_overhead=0,
                engine_throughput=profile.engine_throughput(),
                leaks=[],
            )
            yield result


@dataclass
class ComparisonResult:
    """Result comparing two implementations against the same behavioral tests."""

    left: DriverResult
    right: DriverResult
    tests_passed: list[str]
    tests_failed: list[str]


def compare_results(left: DriverResult, right: DriverResult) -> ComparisonResult:
    """Compare two driver results and produce a structured comparison.

    Returns a ComparisonResult with passed/failed tests and the
    measured differences between the two implementations.
    """
    tests_passed = []
    tests_failed = []

    # Check startup parity (within 10% tolerance)
    if (
        left.startup_ms is not None
        and right.startup_ms is not None
    ):
        max_val = max(left.startup_ms, right.startup_ms)
        if max_val == 0:
            tests_passed.append("startup_parity")
        elif abs(left.startup_ms - right.startup_ms) < max_val * 0.1:
            tests_passed.append("startup_parity")
        else:
            tests_failed.append("startup_parity")

    # Check gateway overhead parity (within 20% tolerance)
    if (
        left.gateway_overhead is not None
        and right.gateway_overhead is not None
    ):
        max_val = max(left.gateway_overhead, right.gateway_overhead)
        if max_val == 0:
            tests_passed.append("gateway_overhead_parity")
        elif abs(left.gateway_overhead - right.gateway_overhead) < max_val * 0.2:
            tests_passed.append("gateway_overhead_parity")
        else:
            tests_failed.append("gateway_overhead_parity")

    return ComparisonResult(
        left=left,
        right=right,
        tests_passed=tests_passed,
        tests_failed=tests_failed,
    )
