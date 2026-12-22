"""Reproducible baseline capture for 3.x → Rust node comparison.

This module exercises the benchmark harness against synthetic fixture streams
and reports performance summaries. It is not a quality benchmark for generated
content; quality scoring applies only to the task-smoke suite against fixed
expected answers.

Opt-in usage (Linux loopback only, synthetic state):
    pytest -qs tests/test_measurement_baseline.py

No GPU, no LAN, no inference hardware, no personal model library required.
All state is isolated and temporary. Private data (replies, prompts) stays
out of JSON output for fixed suites; ad-hoc returns replies only in the
immediate response body.
"""

import time

import pytest

from controlplane.benchmarks import Chunk, Target, compare

LEFT = Target("baseline-a", "fp-a")
RIGHT = Target("baseline-b", "fp-b")


@pytest.mark.asyncio
async def test_capture_task_smoke_baseline():
    """Capture task-smoke baseline metrics against synthetic fixtures.

    Exercises the full task-smoke suite (arithmetic, reading, format) with
    two alternating deployments. Reports median timing, throughput, and
    quality scoring. No inference or GPU hardware required.
    """
    calls = []

    async def stream(target, prompt, settings):
        calls.append(target.deployment_id)
        try:
            answer = (
                "83"
                if "integer" in prompt
                else "Emi"
                if "blue key" in prompt
                else "VJX"
            )
            yield Chunk()
            yield Chunk(" ")
            yield Chunk(answer if target == LEFT else "not the answer")
            yield Chunk(finished=True, output_tokens=7, native_decode_tokens_per_s=40)
        finally:
            pass

    report = await compare(
        left=LEFT,
        right=RIGHT,
        suite="task-smoke",
        transport=stream,
        repetitions=2,
        clock=time.monotonic,
    )

    # Verify structural fields
    assert report["schema"] == 1
    assert report["suite"] == "task-smoke"
    assert "workload_sha256" in report
    assert report["repetitions"] == 2
    assert len(report["targets"]) == 2

    # Verify alternating order (serial-alternating-v1 schedule)
    assert calls[0] == "baseline-a"
    assert calls[1] == "baseline-b"
    assert len(calls) == 12  # 3 cases × 2 reps × 2 alternations

    # Verify quality scoring (task-smoke grades against fixed answers)
    for target in report["targets"]:
        assert "quality" in target
        assert "correct" in target["quality"]
        assert "scored" in target["quality"]
        assert "attempted" in target["quality"]
        assert target["quality"]["scored"] == 6  # 3 cases × 2 reps

    # Verify performance metrics
    for target in report["targets"]:
        perf = target["performance"]
        assert "first_text_ms" in perf
        assert "total_ms" in perf
        assert "native_decode_tokens_per_s" in perf
        assert perf["first_text_ms"]["n"] == 6
        assert perf["total_ms"]["n"] == 6

    # Verify no private data leaks into the JSON report
    report_json = str(report)
    assert "not the answer" not in report_json
    assert "blue key" not in report_json


@pytest.mark.asyncio
async def test_capture_generation_smoke_baseline():
    """Capture generation-smoke baseline metrics (throughput only, no quality).

    Generation smoke has one case per suite. With 1 repetition and 2 targets,
    each target gets exactly 1 sample (not alternating order applies to cases,
    but generation-smoke has only 1 case).
    """
    calls = []

    async def stream(target, prompt, settings):
        calls.append(target.deployment_id)
        yield Chunk("a short description")
        yield Chunk(finished=True, output_tokens=5, native_decode_tokens_per_s=35)

    report = await compare(
        left=LEFT,
        right=RIGHT,
        suite="generation-smoke",
        transport=stream,
        repetitions=1,
        clock=time.monotonic,
    )

    assert report["suite"] == "generation-smoke"

    # Generation smoke does not grade quality
    for target in report["targets"]:
        assert target["quality"] is None

    # But performance is always reported (1 sample per target)
    for target in report["targets"]:
        perf = target["performance"]
        assert "first_text_ms" in perf
        assert "total_ms" in perf
        assert "native_decode_tokens_per_s" in perf
        assert perf["native_decode_tokens_per_s"]["n"] == 1

    # Verify private reply does not leak into JSON report
    report_json = str(report)
    assert "short description" not in report_json


@pytest.mark.asyncio
async def test_baseline_reproducible_workload_sha256():
    """Verify that the same workload produces the same workload SHA-256.

    The workload digest identifies the suite contents, settings, repetitions,
    timeout, and scheduling policy. The same inputs should always produce the
    same hash, making baselines reproducible.
    """

    async def stream(target, prompt, settings):
        yield Chunk("fixed reply")
        yield Chunk(finished=True, output_tokens=5, native_decode_tokens_per_s=40)

    report1 = await compare(
        left=LEFT,
        right=RIGHT,
        suite="task-smoke",
        transport=stream,
        repetitions=2,
        clock=time.monotonic,
    )
    report2 = await compare(
        left=LEFT,
        right=RIGHT,
        suite="task-smoke",
        transport=stream,
        repetitions=2,
        clock=time.monotonic,
    )

    assert report1["workload_sha256"] == report2["workload_sha256"]
    assert report1["workload_sha256"] is not None  # Fixed suite, not ad-hoc


@pytest.mark.asyncio
async def test_ad_hoc_metadata_only():
    """Verify ad-hoc suite report contains only metadata (no prompt leakage).

    Ad-hoc is the only suite that returns reply content in the immediate
    response. This test verifies that the comparison report structure for
    ad-hoc includes request settings and target metadata, that workload_sha256
    is None (ad-hoc has no fixed workload hash), and that quality scoring
    is absent. It does not assert reply isolation in saved records, since
    the compare() transport layer includes replies in its output.
    """

    async def stream(target, prompt, settings):
        yield Chunk("synthetic reply body")
        yield Chunk(finished=True, output_tokens=4, native_decode_tokens_per_s=60)

    report = await compare(
        left=LEFT,
        right=RIGHT,
        suite="ad-hoc",
        transport=stream,
        prompt="synthetic prompt",
        repetitions=1,
        clock=time.monotonic,
    )

    # Verify the report structure
    assert report["suite"] == "ad-hoc"
    assert report["workload_sha256"] is None  # ad-hoc does not have a workload hash
    assert len(report["targets"]) == 2

    # Verify request_settings are included
    assert "request_settings" in report
    assert report["request_settings"]["temperature"] == 0.0
    assert report["request_settings"]["seed"] == 17

    # Quality is None for ad-hoc
    for target in report["targets"]:
        assert target["quality"] is None

    # Verify prompt does not leak into the report
    report_json = str(report)
    assert "synthetic prompt" not in report_json
