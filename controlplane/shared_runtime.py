"""Choose a native router for ordinary new on-demand model setups.

Explicit groups and existing standalone records are not silently converted.
"""

from . import deployment_sets, runtime_pool
from .store import identity


def choose(store, data):
    profile = data.get("configuration")
    if not profile and data.get("profile_id"):
        profile = store.get("profile", data["profile_id"])
    if not profile or not data["enabled"]:
        return None, False
    candidate = data | {"profile_snapshot": profile}
    if runtime_pool.validate(
        candidate | {"engine_pool": True, "members": [candidate]}, store
    ):
        return None, False
    owners = []
    for unit in deployment_sets.units(store):
        if (
            not unit.get("shared_native")
            or not unit.get("engine_pool")
            or any(unit[key] != data[key] for key in deployment_sets.POLICY_KEYS)
        ):
            continue
        if not runtime_pool.validate(
            unit | {"members": [*unit["members"], candidate]}, store
        ):
            owners.append(unit)
    # Prefer the most established compatible runtime; stable across polling.
    owners.sort(key=lambda unit: (-len(unit["members"]), unit["id"]))
    return (owners[0] if owners else None), True


def review(data, unit, active):
    return identity(
        {
            "setup": data,
            "owner": unit["id"],
            "revision": unit["revision"],
            "members": [(m["id"], m["revision"]) for m in unit["members"]],
            "running": active,
        }
    )
