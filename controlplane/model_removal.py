"""Review and atomically remove a model and only its referencing deployment rows."""

from .manager import ACTIVE, Conflict
from .store import identity


def _scope(manager, ident, *, before_files_revision=None):
    store = manager.store
    model = store.get("artifact", ident)
    members = sorted(
        (
            row
            for row in store.list("deployment")
            if row.get("profile_snapshot", {}).get("artifact_id") == ident
        ),
        key=lambda row: row["id"],
    )
    owner_ids = {}
    units = {}
    for member in members:
        owner = manager.unit(member["id"])
        units[owner["id"]] = owner
        owner_ids[member["id"]] = owner["id"]
    pending = any(
        snapshot["id"] in units
        or any(
            entry.get("data", {}).get("artifact_id") == ident
            for entry in snapshot.get("rows", [])
        )
        for snapshot in store.list("desired")
    )
    busy = [
        unit["name"]
        for unit in units.values()
        if manager.unit_busy(unit) or any(m["state"] in ACTIVE for m in unit["members"])
    ]
    blockers = []
    if busy:
        blockers.append("Unload before removing: " + ", ".join(busy) + ".")
    if pending:
        blockers.append(
            "Apply or discard pending configuration before removing the model."
        )
    if any(
        job.get("state") in {"QUEUED", "RUNNING", "STOPPING"}
        and (
            job.get("restore_artifact_id") == ident
            or job.get("model_id") == ident
            or (model.get("repo") and job.get("repo") == model["repo"])
        )
        for job in store.list("job")
    ):
        blockers.append(
            "Wait for operations on this model to finish before removing it."
        )
    if before_files_revision is not None and (
        model["revision"] != before_files_revision + 1
        or not model.get("storage_missing")
    ):
        raise Conflict("The model changed. Review removal again.")
    token = identity(
        {
            "model": [
                model["id"],
                before_files_revision
                if before_files_revision is not None
                else model["revision"],
            ],
            "members": [(row["id"], row["revision"]) for row in members],
            "owners": [
                (uid, units[uid]["revision"], units[uid]["member_ids"])
                for uid in sorted(units)
            ],
        }
    )
    return model, members, owner_ids, units, token, blockers


def preview(manager, ident):
    _, members, _, _, token, blockers = _scope(manager, ident)
    return {
        "token": token,
        "blockers": blockers,
        "deployments": [{"id": row["id"], "name": row["name"]} for row in members],
    }


def remove(
    manager,
    ident,
    expected,
    *,
    before_files_revision=None,
    removed_bytes=0,
    keep_model=False,
):
    """Call with Manager.lock held. No disk deletion or runtime-wide deletion."""
    store = manager.store
    model, members, owner_ids, units, token, blockers = _scope(
        manager, ident, before_files_revision=before_files_revision
    )
    if expected != token:
        raise Conflict("The model or its deployments changed. Review removal again.")
    if blockers:
        raise Conflict(" ".join(blockers))
    removed_ids = {member["id"] for member in members}
    with store.transaction() as connection:
        if store.get("artifact", ident, connection)["revision"] != model["revision"]:
            raise Conflict("The model changed. Review removal again.")
        for unit in units.values():
            if not unit["multi_model"]:
                continue
            row = store.get("deployment_set", unit["id"], connection)
            store.put(
                "deployment_set",
                row
                | {
                    "member_ids": [i for i in row["member_ids"] if i not in removed_ids]
                },
                expected=unit["revision"],
                c=connection,
            )
        for member in members:
            if (
                store.get("deployment", member["id"], connection)["revision"]
                != member["revision"]
            ):
                raise Conflict("A deployment changed. Review removal again.")
            store.delete("deployment", member["id"], connection)
            store.event(
                "deployment_removed",
                {
                    "name": member["name"],
                    "pool": units[owner_ids[member["id"]]]["name"],
                },
                member["id"],
                connection,
            )
        if not keep_model:
            store.delete("artifact", ident, connection)
            store.event(
                "delete",
                {
                    "kind": "models",
                    "id": ident,
                    "deployment_ids": sorted(removed_ids),
                    "disk_files_preserved": before_files_revision is None,
                },
                c=connection,
            )
    return {
        "deleted": None if keep_model else ident,
        "deployments_removed": sorted(removed_ids),
        "disk_files_preserved": before_files_revision is None,
    } | ({"removed_bytes": removed_bytes} if before_files_revision is not None else {})
