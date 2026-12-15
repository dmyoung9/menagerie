"""Serving deployments, grouped into pools.

A pool owns its shared residency policy and its runtime settings (one runtime
installation, one device, one serving port) for zero or more individually
supervised model members. A standalone model is a one-member unit outside
any pool. An owning set never changes its members' aliases or profile snapshots.
"""

from . import lifecycle, runtime_protocol

POLICY_KEYS = (
    "residency",
    "priority",
    "idle_timeout",
    "allow_eviction",
    "enabled",
    "queue_timeout",
)


def units(store, *, connection=None):
    observations = None
    if connection is not None:
        observations = {
            row["id"]: row for row in store.list("runtime_observation", connection)
        }
    members = {
        d["id"]: d
        | {
            "runtime_observation": runtime_protocol.observation(
                store, d, records=observations
            )
        }
        for d in store.list("deployment", connection)
    }
    sets = store.list("deployment_set", connection)
    owned = {i for s in sets for i in s["member_ids"]}
    return [
        s | {"members": [members[i] for i in s["member_ids"]], "multi_model": True}
        for s in sets
    ] + [
        d | {"member_ids": [d["id"]], "members": [d], "multi_model": False}
        for d in members.values()
        if d["id"] not in owned
    ]


def unit_for(store, ident):
    return next(
        (u for u in units(store) if u["id"] == ident or ident in u["member_ids"]), None
    )


def expand(store, ids):
    result = []
    for ident in ids:
        unit = unit_for(store, ident)
        if unit is None:
            raise KeyError(f"Unknown deployment: {ident}")
        result.extend(i for i in unit["member_ids"] if i not in result)
    return result


def state(unit):
    members = unit.get("members") or []
    if not members:
        return "STOPPED"
    states = [d["state"] for d in members]
    if all(s == "READY" for s in states):
        return "READY"
    if "STOPPING" in states:
        return "STOPPING"
    for loading in ("LOADING", "STARTING", "QUEUED", "VALIDATING"):
        if loading in states:
            return loading
    if any(s in {"READY", "DEGRADED"} for s in states):
        return "DEGRADED"
    if any(s in {"FAILED", "ERROR"} for s in states):
        return "FAILED"
    return "STOPPED"


def member_visible(deployment, unit, settings, *, unit_state=None):
    """The one publication rule shared by the dashboard and gateway."""
    return lifecycle.visible(
        deployment
        | {
            "state": unit_state if unit_state is not None else state(unit),
            "enabled": deployment["enabled"] and unit["enabled"],
        },
        settings,
    )


def describe(unit, settings, inflight=None, request_totals=None):
    value = state(unit)
    members = [
        d
        | {
            "inflight": (inflight or {}).get(d["id"], 0),
            "historical_requests": (request_totals or {}).get(d["id"], 0),
            "lifecycle": lifecycle.describe(d, settings)
            | {"serving": member_visible(d, unit, settings, unit_state=value)},
        }
        for d in unit["members"]
    ]
    errors = [
        f"{d['name']}: {d['failure_reason']}"
        for d in members
        if d.get("failure_reason") and d["state"] in {"FAILED", "ERROR", "DEGRADED"}
    ]
    effective = unit | {"state": value, "failure_reason": "; ".join(errors) or None}
    derived = lifecycle.describe(effective, settings)
    if errors:
        derived.update(failure="; ".join(errors), last_stop_reason=None)
    return effective | {
        "members": members,
        "inflight": sum((inflight or {}).get(d["id"], 0) for d in members),
        "historical_requests": sum(d["historical_requests"] for d in members),
        "lifecycle": derived,
    }
