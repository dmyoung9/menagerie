import asyncio
import json
from itertools import count

import pytest

from controlplane.benchmarks import MAX_REPLY_CHARS, Chunk, Target, compare

LEFT = Target("small", "weights-v1/engine-a")
RIGHT = Target("large", "weights-v2/engine-b")


@pytest.mark.asyncio
async def test_compare_matches_inputs_alternating_order_and_separates_scores():
    calls = []
    cleaned = []
    ticks = count(0, 1)

    async def stream(target, prompt, settings):
        calls.append((target.deployment_id, prompt, settings))
        try:
            answer = (
                "83"
                if "integer" in prompt
                else "Emi"
                if "blue key" in prompt
                else "VJX"
            )
            yield Chunk()  # role/metadata-only event
            yield Chunk(" ")
            yield Chunk(answer if target == LEFT else "not the answer")
            yield Chunk(finished=True, output_tokens=2, native_decode_tokens_per_s=40)
        finally:
            cleaned.append(target)

    report = await compare(
        LEFT, RIGHT, suite="task-smoke", transport=stream, clock=lambda: next(ticks) / 8
    )
    assert [call[0] for call in calls] == ["small", "large", "large", "small"] * 3
    assert all(calls[i][1:] == calls[i + 1][1:] for i in range(0, len(calls), 2))
    assert len(set(call[2] for call in calls)) == 1
    assert len(cleaned) == 12
    left, right = report["targets"]
    assert left["quality"] == {"correct": 6, "scored": 6, "attempted": 6}
    assert right["quality"] == {"correct": 0, "scored": 6, "attempted": 6}
    assert left["performance"]["first_text_ms"] == {"median": 125, "n": 6}
    assert left["performance"]["total_ms"] == {"median": 250, "n": 6}
    assert left["performance"]["native_decode_tokens_per_s"] == {"median": 40, "n": 6}
    report_body = json.dumps(report, allow_nan=False)
    assert "not the answer" not in report_body and "blue key" not in report_body
    assert "weights-v2/engine-b" in report_body
    repeated = await compare(LEFT, RIGHT, suite="task-smoke", transport=stream)
    assert report["workload_sha256"] == repeated["workload_sha256"]


@pytest.mark.asyncio
async def test_unavailable_timing_and_truncated_quality_not_fabricated():
    async def stream(target, prompt, settings):
        yield Chunk("example")
        if target == LEFT:
            yield Chunk(
                finished=True,
                truncated=True,
                output_tokens=True,
                native_decode_tokens_per_s=float("nan"),
            )

    report = await compare(
        LEFT, RIGHT, suite="task-smoke", repetitions=1, transport=stream
    )
    left, right = report["targets"]
    assert (
        left["quality"]
        == right["quality"]
        == {
            "correct": 0,
            "scored": 0,
            "attempted": 3,
        }
    )
    assert left["samples"][0]["truncated"]
    assert all(sample["status"] == "incomplete" for sample in right["samples"])
    for result in (left, right):
        assert result["performance"]["native_decode_tokens_per_s"] == {
            "median": None,
            "n": 0,
        }
    json.dumps(report, allow_nan=False)


@pytest.mark.asyncio
async def test_oversized_answer_cut_off_and_raw_failure_text_omitted():
    cleaned = []

    async def stream(target, prompt, settings):
        try:
            if target == LEFT:
                yield Chunk("a" * (MAX_REPLY_CHARS + 1), finished=True)
            else:
                raise ValueError("private diagnostic")
        finally:
            cleaned.append(target)

    report = await compare(
        LEFT, RIGHT, suite="generation-smoke", repetitions=1, transport=stream
    )
    left, right = report["targets"]
    assert [left["samples"][0]["status"], right["samples"][0]["status"]] == [
        "incomplete",
        "failed",
    ]
    assert left["quality"] is None and right["quality"] is None
    assert cleaned == [LEFT, RIGHT]
    assert "private diagnostic" not in json.dumps(report)


@pytest.mark.asyncio
async def test_request_timeout_closes_stream_and_user_cancellation_propagates():
    entered = asyncio.Event()
    cleaned = []

    async def stream(target, prompt, settings):
        try:
            entered.set()
            await asyncio.Event().wait()
            yield Chunk("never")
        finally:
            cleaned.append(target)

    report = await compare(
        LEFT,
        RIGHT,
        suite="generation-smoke",
        repetitions=1,
        timeout_s=0.02,
        transport=stream,
    )
    assert [row["samples"][0]["status"] for row in report["targets"]] == ["timeout"] * 2
    assert cleaned == [LEFT, RIGHT]
    entered.clear()
    task = asyncio.create_task(
        compare(LEFT, RIGHT, suite="generation-smoke", transport=stream)
    )
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert cleaned == [LEFT, RIGHT, LEFT]


@pytest.mark.asyncio
async def test_rejects_duplicate_and_out_of_bounds_without_inference():
    async def stream(target, prompt, settings):
        raise AssertionError("validation must not reach transport")
        yield Chunk()

    with pytest.raises(ValueError, match="different deployments"):
        await compare(LEFT, LEFT, suite="task-smoke", transport=stream)
    with pytest.raises(ValueError, match="one to three"):
        await compare(LEFT, RIGHT, suite="task-smoke", transport=stream, repetitions=4)
    with pytest.raises(ValueError, match="time limit"):
        await compare(LEFT, RIGHT, suite="task-smoke", transport=stream, timeout_s=21)
