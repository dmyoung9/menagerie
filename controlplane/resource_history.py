"""Retained per-run resource summaries; configuration restoration stays independent."""

import json
import time

from .resources import run_profile_hash
from .store import encode, identity


def performance_samples(store, ident, hours):
    """Match retained samples to execution identity, never alias or mutable names."""
    from .resources import profile_hash

    deployment = store.get("deployment", ident)
    profile = deployment["profile_snapshot"]
    fingerprint = profile_hash(
        profile,
        store.get("artifact", profile["artifact_id"]),
        store.get("runtime", profile["runtime_id"]),
        deployment["gpu"],
    )
    now = time.time()
    cutoff = now - hours * 3600
    all_runs = store.list("session")
    next_start = {}
    seen = {}
    for run in sorted(all_runs, key=lambda s: s.get("started_at", 0), reverse=True):
        source = run.get("deployment_id") or run.get("deployment_snapshot", {}).get(
            "id"
        )
        next_start[run["id"]] = seen.get(source, now)
        seen[source] = run.get("started_at", now)
    runs = sorted(
        (
            s
            for s in all_runs
            if (s.get("ended_at") or now) >= cutoff
            and (s.get("deployment_id") or s.get("deployment_snapshot", {}).get("id"))
            == ident
            and run_profile_hash(s) == fingerprint
            and not s.get("pool_aggregate")
        ),
        key=lambda s: s["started_at"],
        reverse=True,
    )[:1000]
    result = []
    # Bound database reads as well as the response. Downsample inside each matched
    # run, not across configurations (which can hide short runs completely).
    budget = max(1, 1000 // max(1, len(runs)))
    with store.connect() as c:
        for run in runs:
            source_id = run.get("deployment_id") or run["deployment_snapshot"]["id"]
            start = max(cutoff, run["started_at"])
            end = min(now, run.get("ended_at") or now, next_start[run["id"]] - 0.000001)
            bucket = max(2, (end - start) / budget)
            metric_path = "$.deployments." + json.dumps(source_id)
            rows = c.execute(
                "SELECT ts,data FROM samples WHERE ts IN ("
                "SELECT max(ts) FROM samples WHERE ts>=? AND ts<=? "
                "AND json_extract(data,?) IS NOT NULL "
                "AND (json_extract(data,?) IS NULL OR json_extract(data,?)=?) "
                "GROUP BY CAST((ts-?)/? AS INTEGER)) ORDER BY ts LIMIT ?",
                (
                    start,
                    end,
                    metric_path,
                    metric_path + ".session_id",
                    metric_path + ".session_id",
                    run["id"],
                    start,
                    bucket,
                    budget,
                ),
            ).fetchall()
            for row in rows:
                sample = json.loads(row["data"])
                observed = sample["deployments"][source_id]
                result.append(
                    {
                        "ts": row["ts"],
                        "deployments": {ident: observed | {"session_id": run["id"]}},
                        "runtime_metrics": {
                            ident: sample.get("runtime_metrics", {}).get(source_id, {})
                        },
                    }
                )
    return sorted(result, key=lambda s: s["ts"])


def retained(store, settings):
    cutoff = time.time() - settings["summary_days"] * 86400
    return [
        s
        for s in store.list("session")
        if s.get("profile_hash")
        and s.get("resource_history_retained", True)
        and s.get("started_at", 0) >= cutoff
    ]


def fit_hardware(host):
    """Conservatively match one reported device topology on the local host."""
    devices = host.get("gpus") or []
    if len(devices) != 1:
        return None
    d = devices[0]
    if not d.get("name") or type(d.get("index")) is not int:
        return None
    total, ram, cpu = (
        d.get("total_mib"),
        host.get("ram_total_mib"),
        host.get("cpu_count"),
    )
    if not all(type(v) in (int, float) and 0 < v < 10**9 for v in (total, ram, cpu)):
        return None
    return identity([d["index"], d["name"], total, ram, cpu])


def fit_worker_evidence(runs, fingerprint, config, hardware):
    """Use completed, matching model-worker runs; keep them out of admission."""
    ctx = config.get("ctx-size", config.get("max-model-len"))
    if type(ctx) is not int or ctx < 1 or hardware is None:
        return None
    matches = []
    for run in runs:
        if (
            run.get("outcome") != "stopped"
            or not run.get("ended_at")
            or run.get("worker_fit_hardware") != hardware
            or run.get("worker_fit_context") != ctx
            or run_profile_hash(run) != fingerprint
        ):
            continue
        size = (run.get("worker_buffers") or {}).get("gpu_mib")
        if type(size) in (float, int) and 0 < size < 10**9:
            matches.append(size)
    return (
        {"context_tokens": ctx, "sample_count": len(matches), "gpu_mib": max(matches)}
        if matches
        else None
    )


def discover_fit_evidence(store, settings, host, repo, revision, sha256, context):
    """Match repeat native worker readings against complete current execution identities."""
    from .resources import profile_hash

    hardware = fit_hardware(host)
    if hardware is None:
        return None
    artifacts = {
        a["id"]: a
        for a in store.list("artifact")
        if a.get("source") == "huggingface"
        and (a.get("repo") or "").casefold() == repo.casefold()
        and a.get("source_revision") == revision
        and a.get("sha256") == sha256
    }
    if not artifacts:
        return None
    runs = retained(store, settings)
    candidates = []
    for deployment in store.list("deployment"):
        profile = deployment.get("profile_snapshot") or {}
        artifact = artifacts.get(profile.get("artifact_id"))
        config = profile.get("config") or {}
        if (
            artifact is None
            or not profile.get("runtime_id")
            or config.get("ctx-size", config.get("max-model-len")) != context
            or config.get("parallel", 1) != 1
            or config.get("mmproj")
            or config.get("draft")
            or config.get("model-draft")
        ):
            continue
        try:
            runtime = store.get("runtime", profile["runtime_id"])
        except KeyError:
            continue
        if not (runtime.get("capabilities") or {}).get("sha256"):
            continue
        fingerprint = profile_hash(profile, artifact, runtime, deployment.get("gpu", 0))
        match = fit_worker_evidence(runs, fingerprint, config, hardware)
        if match and match["sample_count"] >= 2:
            candidates.append(
                match
                | {
                    "deployment": deployment["name"],
                    "engine": runtime["name"],
                }
            )
    return max(
        candidates,
        key=lambda result: (result["sample_count"], result["gpu_mib"]),
        default=None,
    )


def observed_context(observation):
    placement = observation.get("placement") or {}
    memory = observation.get("memory") or {}
    if placement.get("devices"):
        return placement.get("n_ctx")
    if memory.get("status") == "measured":
        return (memory.get("effective") or {}).get("n_ctx")
    return None


def retain_worker_buffers(previous, observation):
    """Preserve observed per-worker buffer totals, never a router process peak."""
    if observation.get("residency") != "resident":
        return previous
    placement = observation.get("placement") or {}
    memory = observation.get("memory") or {}
    if placement.get("devices"):
        devices = placement["devices"]
        source = "worker-log-buffers"
        fields = (
            "model",
            "mapped_model",
            "kv",
            "compute",
            "pinned_compute",
            "draft_kv",
            "draft_compute",
            "pinned_draft_compute",
            "projector_compute",
        )
    elif memory.get("status") == "measured":
        devices = (memory.get("effective") or {}).get("devices") or []
        source = "native-measured-buffers"
        fields = ("model", "context", "compute")
    else:
        return previous
    if not any(
        type(d.get("model")) is int
        and d["model"] > 0
        or type(d.get("mapped_model")) is int
        and d["mapped_model"] > 0
        for d in devices
    ):
        return previous
    totals = {}
    prior = previous if previous and previous.get("source") == source else {}
    for kind, field in (("device", "gpu_mib"), ("host", "host_buffer_mib")):
        samples = [
            d[key]
            for d in devices
            if d.get("kind") == kind
            for key in fields
            if type(d.get(key)) is int and d[key] >= 0
        ]
        if samples:
            totals[field] = max(sum(samples) / 1048576, prior.get(field, 0))
        elif field in prior:
            totals[field] = prior[field]
    return {"source": source} | totals if totals else previous


def summaries(store, settings, artifact_id=None):
    groups = {}
    for run in retained(store, settings):
        if run.get("pool_aggregate") and not run.get("worker_buffers"):
            continue
        artifact = run.get("artifact_identity", {})
        if artifact_id is not None and artifact.get("id") != artifact_id:
            continue
        fingerprint = run_profile_hash(run)
        key = (artifact.get("id"), fingerprint)
        group = groups.setdefault(
            key,
            {
                "artifact_id": artifact.get("id"),
                "model_name": artifact.get("name", "Unknown model"),
                "profile_hash": fingerprint,
                "configuration": run.get("deployment_snapshot", {})
                .get("profile_snapshot", {})
                .get("config", {}),
                "runtime_name": run.get("runtime_identity", {}).get("name"),
                "gpu_index": run.get("deployment_snapshot", {}).get("gpu"),
                "runs": [],
            },
        )
        group["runs"].append(
            {
                k: run.get(k)
                for k in (
                    "id",
                    "started_at",
                    "ended_at",
                    "outcome",
                    "peak_gpu_mib",
                    "peak_ram_mib",
                    "runtime_observation",
                    "worker_buffers",
                )
            }
        )
        if run.get("pool_aggregate"):
            # Keep the worker evidence, not the router's RSS or GPU process peak.
            group["runs"][-1].update(peak_gpu_mib=None, peak_ram_mib=None)
    result = []
    for group in groups.values():
        runs = sorted(group["runs"], key=lambda r: r["started_at"], reverse=True)
        group.update(
            runs=runs,
            run_count=len(runs),
            first_run_at=runs[-1]["started_at"],
            last_run_at=runs[0]["started_at"],
        )
        for field in ("gpu", "ram"):
            values = [
                r[f"peak_{field}_mib"]
                for r in runs
                if r[f"peak_{field}_mib"] is not None
            ]
            group[field] = {
                "sample_count": len(values),
                "mean_peak_mib": sum(values) / len(values) if values else None,
                "max_peak_mib": max(values) if values else None,
            }
        worker_runs = [
            r["worker_buffers"]
            for r in runs
            if r["worker_buffers"] and r.get("outcome") == "stopped"
        ]
        if worker_runs:
            group["worker_buffers"] = {
                field: {
                    "sample_count": len(values),
                    "max_mib": max(values, default=None),
                }
                for field in ("gpu_mib", "host_buffer_mib")
                if (values := [r[field] for r in worker_runs if field in r])
            }
        result.append(group)
    return sorted(result, key=lambda g: g["last_run_at"], reverse=True)


def prune(store, settings, c):
    """Bound resource summaries, without deleting restorable session snapshots."""
    cutoff = time.time() - settings["summary_days"] * 86400
    size = 0
    quota = settings["history_quota_mib"] * 1048576
    for run in sorted(
        store.list("session", c), key=lambda s: s.get("started_at", 0), reverse=True
    ):
        if run.get("outcome") == "running" or not run.get(
            "resource_history_retained", True
        ):
            continue
        size += len(
            encode(
                {
                    k: run.get(k)
                    for k in (
                        "id",
                        "profile_hash",
                        "started_at",
                        "ended_at",
                        "peak_gpu_mib",
                        "peak_ram_mib",
                        "runtime_observation",
                        "worker_buffers",
                        "worker_fit_hardware",
                        "worker_fit_context",
                    )
                }
            )
        )
        if run.get("started_at", 0) < cutoff or size > quota:
            run.pop("peak_gpu_mib", None)
            run.pop("peak_ram_mib", None)
            run.pop("runtime_observation", None)
            run.pop("worker_buffers", None)
            run.pop("worker_fit_hardware", None)
            run.pop("worker_fit_context", None)
            store.put(
                "session",
                run | {"resource_history_retained": False},
                historical=False,
                c=c,
            )
