"""Scoped settings observed by a real engine worker, not launch estimates."""

import json

from . import resource_history, resources, runtime_protocol


def measured_context(facts, config):
    if not facts or facts.get("residency") != "resident":
        return None
    placement = facts.get("placement") or {}
    memory = facts.get("memory") or {}
    resolved = facts.get("resolved") or {}
    if placement.get("devices"):
        value = placement.get("n_ctx")
    elif memory.get("status") == "measured":
        value = (memory.get("effective") or {}).get("n_ctx")
    elif facts.get("source") == "runtime /props" and resolved.get("n_parallel") == 1:
        value = resolved.get("n_ctx")
    else:
        return None
    if type(value) is not int or not 0 < value <= 2**31 - 1:
        return None
    # Only pin when the context observed by this worker can be applied at
    # the same scope. Automatic or multiple slots can change that mapping.
    return {
        "value": value,
        "pin": config.get("parallel") == 1 and config.get("ctx-size") in (None, 0),
    }


def context_for(store, deployment, runtime, artifact, host):
    if runtime.get("engine") != "llama.cpp":
        return None
    profile = deployment["profile_snapshot"]
    # Raw arguments can override structured flags or set aliases that we cannot
    # reliably attribute; don't expose a pin action on that execution path.
    if profile.get("raw_args"):
        return None
    config = profile["config"]
    state = deployment.get("state")
    if state in {"READY", "DEGRADED", "LOADING"}:
        fact = measured_context(runtime_protocol.observation(store, deployment), config)
        return fact | {"state": "live"} if fact else None
    if state != "STOPPED" or not runtime.get("capabilities", {}).get("sha256"):
        return None
    fingerprint = resources.profile_hash(profile, artifact, runtime, deployment["gpu"])
    # Only the immediately preceding successful run of this deployment is
    # "Last run". Never fish for an older match across configuration changes.
    with store.connect() as conn:
        row = conn.execute(
            "SELECT data FROM objects WHERE kind='session'"
            " AND json_extract(data, '$.deployment_id')=?"
            " ORDER BY json_extract(data, '$.started_at') DESC LIMIT 1",
            (deployment["id"],),
        ).fetchone()
        run = json.loads(row[0]) if row else None
    if not run or run.get("outcome") != "stopped" or not run.get("ended_at"):
        return None
    hardware = resource_history.fit_hardware(host)
    if hardware is None or hardware != run.get("worker_fit_hardware"):
        return None
    if resources.run_profile_hash(run) != fingerprint:
        return None
    # Sleeping/unloaded observations replace live facts and may omit allocation.
    # Show no last-run value rather than reconstructing an estimate.
    fact = measured_context(run.get("runtime_observation"), config)
    return fact | {"state": "last"} if fact else None
