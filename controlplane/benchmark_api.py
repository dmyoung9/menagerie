"""Local-only, non-persistent Compare integration for verified native routers."""

import asyncio
import hashlib
import ipaddress
import json
import re
from contextlib import aclosing
from dataclasses import dataclass
from typing import Annotated, Literal

import httpx
from fastapi import Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .apply_ops import unit_fingerprint
from .benchmarks import Chunk, ComparisonInterrupted, Target, compare
from .catalog import apply_reasoning

# These pinned sources each dispatch POST with ?autoload=false without calling
# ensure_model_ready. Unverified builds must never get a start-capable request.
NO_AUTOLOAD_COMMITS = {
    "59b716523f1ba73be12a9f0f51eb4c072b7fa523",  # upstream b12973
    "d7b28968306207fd176e7ff10796ccb6be607865",  # Prism prism-b12128-d7b2896
}
MAX_LINE_BYTES = 65_536
MAX_EVENT_BYTES = 524_288


class CompareBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    deployment_ids: tuple[
        Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]{1,120}$")],
        Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]{1,120}$")],
    ]
    prompt: Annotated[str | None, Field(max_length=2048)] = None
    suite: Literal["quality", "generation"] | None = None

    @model_validator(mode="after")
    def validate_selection(self):
        if self.deployment_ids[0] == self.deployment_ids[1]:
            raise ValueError("Choose two different deployments.")
        if (self.prompt is None) == (self.suite is None):
            raise ValueError("Choose a suite or enter a comparison prompt.")
        if self.prompt is not None and not self.prompt.strip():
            raise ValueError("Enter a comparison prompt.")
        return self


@dataclass(frozen=True)
class Resident:
    target: Target
    alias: str
    identity: tuple
    port: int
    deployment: dict


def _source_verified(runtime):
    if (
        runtime.get("engine") != "llama.cpp"
        or runtime.get("execution_kind") != "native"
    ):
        return False
    capabilities = runtime.get("capabilities") or {}
    if not re.fullmatch(r"[0-9a-f]{64}", capabilities.get("sha256") or ""):
        return False
    version_text = capabilities.get("version") or ""
    version = re.search(
        r"(?mi)^version:[ \t]*[^\n(]+\((?:build)[ \t]+(\d+),[ \t]*commit[ \t]+([0-9a-f]{7,40})\)",
        version_text,
    ) or re.search(
        r"(?mi)^version:[ \t]*(\d+)[ \t]*\(([0-9a-f]{7,40})\)",
        version_text,
    )
    if not version:
        return False
    accepted = {
        "12973": "59b716523f1ba73be12a9f0f51eb4c072b7fa523",
        "12128": "d7b28968306207fd176e7ff10796ccb6be607865",
    }.get(version[1])
    if accepted not in NO_AUTOLOAD_COMMITS or not accepted.startswith(version[2]):
        return False
    commit = (runtime.get("commit") or "").lower()
    return not commit or (len(commit) >= 7 and accepted.startswith(commit))


def _loopback(request):
    server = request.scope.get("server")
    client = request.client
    if not server or not client:
        return False
    try:
        return (
            server[0] == "testserver" or ipaddress.ip_address(server[0]).is_loopback
        ) and ipaddress.ip_address(client.host).is_loopback
    except ValueError:
        return False


def _read_targets(manager, ids, held=None):
    # No external awaits: callers can atomically check + reserve under admission lock.
    if manager.stopping or manager.waiting:
        raise ComparisonInterrupted("Menagerie is busy. Try again when it’s idle.")
    if any(
        count > (1 if ident == held else 0) for ident, count in manager.inflight.items()
    ):
        raise ComparisonInterrupted(
            "Another request is active. Try again when it’s idle."
        )
    selected = []
    for ident in ids:
        try:
            unit = manager.unit(ident)
            d = manager.store.get("deployment", ident)
            runtime = manager.store.get("runtime", d["profile_snapshot"]["runtime_id"])
            owner = manager.store.get("deployment", unit["member_ids"][0])
        except (KeyError, IndexError):
            raise ComparisonInterrupted(
                "A selected deployment is no longer available."
            ) from None
        if not unit.get("engine_pool") or not _source_verified(runtime):
            raise ComparisonInterrupted(
                "This engine build isn’t verified for comparisons without automatic loading."
            )
        if (
            not d.get("enabled")
            or not unit["enabled"]
            or any(m["state"] != "READY" for m in unit["members"])
            or not d.get("session_id")
            or not manager.owned(owner)
            or manager.draining.get(unit["id"])
            or unit["id"] in manager.apply_holds
        ):
            raise ComparisonInterrupted(
                "Load both models before comparing. Neither model will be loaded automatically."
            )
        port = manager.runtime_port(d)
        fingerprint = hashlib.sha256(
            (
                unit_fingerprint(manager.store, unit)
                + runtime["capabilities"]["sha256"]
                + d["id"]
            ).encode()
        ).hexdigest()
        selected.append(
            Resident(
                Target(ident, fingerprint),
                d["alias"],
                (
                    d["session_id"],
                    owner.get("pid"),
                    owner.get("pid_started"),
                    unit["id"],
                ),
                port,
                d,
            )
        )
    return selected


def _same_targets(before, after):
    return all(
        (a.target, a.alias, a.identity, a.port)
        == (b.target, b.alias, b.identity, b.port)
        for a, b in zip(before, after, strict=True)
    )


async def _probe(manager, targets):
    for port in sorted({entry.port for entry in targets}):
        try:
            response = await manager.client.get(
                f"http://127.0.0.1:{port}/models", timeout=1
            )
            response.raise_for_status()
            rows = response.json()["data"]
            if not isinstance(rows, list):
                raise TypeError
            by_alias = {
                row["id"]: row["status"]["value"]
                for row in rows
                if isinstance(row, dict) and isinstance(row.get("status"), dict)
            }
        except (httpx.HTTPError, TypeError, ValueError, KeyError):
            raise ComparisonInterrupted(
                "Couldn’t verify that both models are loaded."
            ) from None
        if any(
            by_alias.get(entry.alias) != "loaded"
            for entry in targets
            if entry.port == port
        ):
            raise ComparisonInterrupted(
                "Load both models before comparing. Neither model will be loaded automatically."
            )


async def _lines(response):
    # Bound incoming data before splitting or buffering provider events.
    pending = b""
    seen = 0
    async for raw in response.aiter_bytes():
        seen += len(raw)
        if seen > MAX_EVENT_BYTES:
            raise ValueError("Benchmark stream exceeded output limit")
        pending += raw
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            if len(line) > MAX_LINE_BYTES:
                raise ValueError("Benchmark event exceeded output limit")
            yield line.strip()
        if len(pending) > MAX_LINE_BYTES:
            raise ValueError("Benchmark event exceeded output limit")


async def _chunks(response):
    reason = None
    output_tokens = None
    decode_rate = None
    async for line in _lines(response):
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            if reason:
                yield Chunk(
                    finished=True,
                    truncated=reason == "length",
                    output_tokens=output_tokens,
                    native_decode_tokens_per_s=decode_rate,
                )
            return
        event = json.loads(data)
        if not isinstance(event, dict) or event.get("error"):
            raise ValueError("Invalid native benchmark event")
        usage = event.get("usage")
        if isinstance(usage, dict) and "completion_tokens" in usage:
            output_tokens = usage["completion_tokens"]
        choices = event.get("choices") or []
        if choices:
            choice = choices[0]
            delta = choice.get("delta") or {}
            content = delta.get("content")
            if isinstance(content, str) and content:
                yield Chunk(content)
            reason = choice.get("finish_reason") or reason
        # Do not report per-token or intermediate timing as the final native rate.
        timings = event.get("timings")
        if reason and isinstance(timings, dict):
            decode_rate = timings.get("predicted_per_second")


def _present(report, suite):
    targets = []
    for entry in report["targets"]:
        samples = entry["samples"]
        succeeded = sum(row["status"] == "complete" for row in samples)
        status = (
            "complete"
            if succeeded == len(samples)
            else "partial"
            if succeeded
            else "failed"
        )
        targets.append(
            {
                "deployment_id": entry["target"]["deployment_id"],
                "execution_fingerprint": entry["target"]["execution_fingerprint"],
                "status": status,
                "reply": samples[0].get("reply") if suite == "ad-hoc" else None,
                **{
                    key: values["median"]
                    for key, values in entry["performance"].items()
                },
                "quality": entry["quality"],
                "samples": [
                    {key: value for key, value in row.items() if key != "reply"}
                    for row in samples
                ],
            }
        )
    return {
        "suite": suite,
        "workload_sha256": report["workload_sha256"],
        "targets": targets,
    }


def mount_benchmarks(app, manager):
    compare_lock = asyncio.Lock()

    @app.post("/api/benchmarks/compare")
    async def benchmark_compare(body: CompareBody, request: Request):
        if not _loopback(request):
            return JSONResponse(
                {"error": "Comparisons are available on loopback only."}, 403
            )
        if compare_lock.locked():
            return JSONResponse({"error": "Another comparison is running."}, 409)
        ids = body.deployment_ids
        async with compare_lock:
            try:
                chosen = _read_targets(manager, ids)
                await _probe(manager, chosen)

                held = None
                request_sequence = manager.request_sequence

                def check_activity():
                    if manager.request_sequence != request_sequence:
                        raise ComparisonInterrupted(
                            "Another request arrived. The comparison was stopped."
                        )
                    if (
                        manager.stopping
                        or manager.waiting
                        or any(
                            count > (1 if ident == held else 0)
                            for ident, count in manager.inflight.items()
                        )
                    ):
                        raise ComparisonInterrupted(
                            "Menagerie is busy. The comparison was stopped."
                        )

                async def stream(target, prompt, settings):
                    nonlocal held, request_sequence
                    if await request.is_disconnected():
                        raise ComparisonInterrupted("Comparison cancelled.")
                    check_activity()
                    current = _read_targets(manager, ids)
                    if not _same_targets(chosen, current):
                        raise ComparisonInterrupted(
                            "A deployment changed. Start a new comparison."
                        )
                    await _probe(manager, current)
                    async with manager.lock:
                        check_activity()
                        current = _read_targets(manager, ids)
                        if not _same_targets(chosen, current):
                            raise ComparisonInterrupted(
                                "A deployment changed. Start a new comparison."
                            )
                        spec = next(
                            entry for entry in current if entry.target == target
                        )
                        if spec.deployment["id"] in manager.member_unloading:
                            raise ComparisonInterrupted("A model is unloading.")
                        deployment = manager.reserve_request(spec.deployment)
                        held = deployment["id"]
                        request_sequence = manager.request_sequence
                    try:
                        payload = {
                            "model": spec.alias,
                            "messages": [{"role": "user", "content": prompt}],
                            "temperature": settings.temperature,
                            "seed": settings.seed,
                            "max_tokens": settings.max_tokens,
                            "stream": True,
                            "stream_options": {"include_usage": True},
                            "cache_prompt": settings.cache_prompt,
                        }
                        payload = apply_reasoning(
                            payload, deployment["profile_snapshot"]
                        )
                        yield Chunk(request_started=True)
                        async with manager.client.stream(
                            "POST",
                            f"http://127.0.0.1:{spec.port}/v1/chat/completions",
                            params={"autoload": "false"},
                            json=payload,
                        ) as response:
                            response.raise_for_status()
                            if not response.headers.get("content-type", "").startswith(
                                "text/event-stream"
                            ):
                                raise ValueError("Expected a native streaming response")
                            async with aclosing(_chunks(response)) as chunks:
                                async for chunk in chunks:
                                    check_activity()
                                    yield chunk
                    finally:
                        manager.release(deployment)
                        held = None

                async def run():
                    return await compare(
                        chosen[0].target,
                        chosen[1].target,
                        suite={
                            "quality": "task-smoke",
                            "generation": "generation-smoke",
                            None: "ad-hoc",
                        }[body.suite],
                        transport=stream,
                        prompt=body.prompt,
                        repetitions=1,
                        timeout_s=15,
                    )

                task = asyncio.create_task(run())
                try:
                    while not task.done():
                        await asyncio.wait({task}, timeout=0.1)
                        if await request.is_disconnected():
                            raise ComparisonInterrupted("Comparison cancelled.")
                        # Benchmark does not hold the gateway lock while generating.
                        # A user request takes priority and cancels the comparison
                        # rather than being stopped or counted in its measurements.
                        check_activity()
                    result = task.result()
                    check_activity()
                    if not _same_targets(chosen, _read_targets(manager, ids)):
                        raise ComparisonInterrupted(
                            "A deployment changed. Start a new comparison."
                        )
                    return _present(result, body.suite or "ad-hoc")
                finally:
                    if not task.done():
                        task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
            except ComparisonInterrupted as exc:
                return JSONResponse({"error": str(exc)}, 409)
