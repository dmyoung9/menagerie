"""Bounded, transport-neutral comparisons of two resolved local deployments."""

import asyncio
import hashlib
import json
import math
import time
from collections.abc import AsyncGenerator, Callable
from contextlib import aclosing
from dataclasses import asdict, dataclass
from statistics import median
from typing import Literal

MAX_REPLY_CHARS = 16_384

SuiteName = Literal["task-smoke", "generation-smoke", "ad-hoc"]


class ComparisonInterrupted(RuntimeError):
    """Stop the suite rather than continuing after an admission change."""


Status = Literal["complete", "timeout", "incomplete", "failed"]


@dataclass(frozen=True)
class Case:
    key: str
    prompt: str
    answer: str | None = None


SUITES: dict[SuiteName, tuple[Case, ...]] = {
    "task-smoke": (
        Case("arithmetic", "Answer with only the integer: (17 * 6) - 19.", "83"),
        Case(
            "reading",
            "Reply with only a name. Noor has a green key. Emi has a blue key. "
            "Who has the blue key?",
            "Emi",
        ),
        Case(
            "format",
            "Reply with exactly the three uppercase letters between these brackets "
            "and nothing else: [VJX].",
            "VJX",
        ),
    ),
    "generation-smoke": (
        Case(
            "everyday",
            "Write a short, detailed description of a small garden after a heavy rain.",
        ),
    ),
}


@dataclass(frozen=True)
class Target:
    # Resolve these server-side from the applied deployment, never from a client URL.
    deployment_id: str
    execution_fingerprint: str


@dataclass(frozen=True)
class Settings:
    temperature: float = 0.0
    seed: int = 17
    max_tokens: int = 96
    cache_prompt: bool = False


@dataclass(frozen=True)
class Chunk:
    # Adapter translates visible assistant output only. Never expose reasoning
    # text as the answer or use it to trigger time to first visible text.
    text: str = ""
    finished: bool = False
    truncated: bool = False
    output_tokens: int | None = None
    native_decode_tokens_per_s: float | None = None
    request_started: bool = False


Transport = Callable[[Target, str, Settings], AsyncGenerator[Chunk, None]]


@dataclass(frozen=True)
class Measurement:
    case: str
    repetition: int
    status: Status
    first_text_ms: float | None = None
    total_ms: float | None = None
    output_tokens: int | None = None
    native_decode_tokens_per_s: float | None = None
    correct: bool | None = None
    truncated: bool = False
    reply: str | None = None


def _rate(value: float | None) -> float | None:
    if type(value) in (float, int) and 0 < value < math.inf:
        return value
    return None


async def _measure(
    transport: Transport,
    target: Target,
    case: Case,
    settings: Settings,
    repetition: int,
    timeout_s: float,
    clock: Callable[[], float],
    *,
    retain_reply: bool,
) -> Measurement:
    start = clock()
    first_text_ms = None
    answer_parts = []
    size = 0
    try:
        async with asyncio.timeout(timeout_s):
            async with aclosing(transport(target, case.prompt, settings)) as stream:
                async for chunk in stream:
                    if chunk.request_started and first_text_ms is None and size == 0:
                        start = clock()
                    if chunk.text:
                        if first_text_ms is None and chunk.text.strip():
                            first_text_ms = (clock() - start) * 1000
                        size += len(chunk.text)
                        if size > MAX_REPLY_CHARS:
                            break
                        if case.answer is not None or retain_reply:
                            answer_parts.append(chunk.text)
                    if not chunk.finished:
                        continue
                    # Distinguish a wrong answer from an answer never produced.
                    comparable = first_text_ms is not None and not chunk.truncated
                    output_tokens = chunk.output_tokens
                    return Measurement(
                        case=case.key,
                        repetition=repetition,
                        status="complete"
                        if first_text_ms is not None
                        else "incomplete",
                        first_text_ms=first_text_ms,
                        total_ms=(clock() - start) * 1000,
                        output_tokens=(
                            output_tokens
                            if type(output_tokens) is int and output_tokens >= 0
                            else None
                        ),
                        native_decode_tokens_per_s=_rate(
                            chunk.native_decode_tokens_per_s
                        ),
                        correct=(
                            "".join(answer_parts).strip() == case.answer
                            if case.answer is not None and comparable
                            else None
                        ),
                        truncated=chunk.truncated,
                        reply="".join(answer_parts) if retain_reply else None,
                    )
    except ComparisonInterrupted:
        raise
    except TimeoutError:
        return Measurement(case.key, repetition, "timeout", first_text_ms)
    except Exception:
        # Error text can include private paths, URLs, request bodies or secrets.
        return Measurement(case.key, repetition, "failed", first_text_ms)
    return Measurement(case.key, repetition, "incomplete", first_text_ms)


def _p50(measurements: list[Measurement], label: str) -> dict:
    values = [
        value
        for sample in measurements
        if sample.status == "complete" and (value := getattr(sample, label)) is not None
    ]
    return {"median": median(values) if values else None, "n": len(values)}


async def compare(
    left: Target,
    right: Target,
    *,
    suite: SuiteName,
    transport: Transport,
    repetitions: int = 2,
    prompt: str | None = None,
    timeout_s: float = 10,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Send identical serial requests in alternating order, at most 18 requests.

    The caller owns admission, stream translation, consistency of execution
    fingerprints, and cancellation when the execution environment changes.
    The core does not load deployments, perform network calls, or persist text.
    """
    if not left.deployment_id or not right.deployment_id:
        raise ValueError("Two deployments are required")
    if left.deployment_id == right.deployment_id:
        raise ValueError("Choose two different deployments")
    if not left.execution_fingerprint or not right.execution_fingerprint:
        raise ValueError("Applied execution identity is required")
    if suite == "ad-hoc":
        if not prompt or not prompt.strip() or len(prompt) > 2048 or repetitions != 1:
            raise ValueError("Ad hoc comparisons require one prompt and one repetition")
    elif suite not in SUITES or prompt is not None:
        raise ValueError("Unknown benchmark suite")
    if type(repetitions) is not int or not 1 <= repetitions <= 3:
        raise ValueError("Choose one to three repetitions")
    if type(timeout_s) not in (int, float) or not 0 < timeout_s <= 20:
        raise ValueError("Invalid request time limit")

    cases = (Case("prompt", prompt),) if suite == "ad-hoc" else SUITES[suite]
    settings = Settings()
    workload = {
        "schema": 1,
        "suite": suite,
        "cases": [asdict(case) for case in cases],
        "settings": asdict(settings),
        "repetitions": repetitions,
        "timeout_s": timeout_s,
        "schedule": "serial-alternating-v1",
    }
    # Do not turn a custom prompt into a reusable fingerprint.
    workload_sha256 = (
        None
        if suite == "ad-hoc"
        else hashlib.sha256(
            json.dumps(workload, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
    )
    targets = (left, right)
    results: list[list[Measurement]] = [[], []]
    pair = 0
    for repetition in range(1, repetitions + 1):
        for case in cases:
            for index in (0, 1) if pair % 2 == 0 else (1, 0):
                sample = await _measure(
                    transport,
                    targets[index],
                    case,
                    settings,
                    repetition,
                    timeout_s,
                    clock,
                    retain_reply=suite == "ad-hoc",
                )
                results[index].append(sample)
            pair += 1

    reports = []
    for target, samples in zip(targets, results, strict=True):
        scored = [sample.correct for sample in samples if sample.correct is not None]
        reports.append(
            {
                "target": asdict(target),
                "samples": [asdict(sample) for sample in samples],
                "performance": {
                    key: _p50(samples, key)
                    for key in (
                        "first_text_ms",
                        "total_ms",
                        "output_tokens",
                        "native_decode_tokens_per_s",
                    )
                },
                "quality": (
                    {
                        "correct": scored.count(True),
                        "scored": len(scored),
                        "attempted": len(samples),
                    }
                    if suite == "task-smoke"
                    else None
                ),
            }
        )
    return {
        "schema": 1,
        "suite": suite,
        "workload_sha256": workload_sha256,
        "repetitions": repetitions,
        "request_settings": asdict(settings),
        "targets": reports,
    }
