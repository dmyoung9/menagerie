"""Read-only causal recovery for retained deployment and runtime-pool history."""

import json

MAX_ORIGIN_LOOKUPS = 50
MAX_EVENT_SEQ = (1 << 53) - 1

# These exact terminal kinds unambiguously identify the entity whose ID appears
# in the event envelope. Route-filter criteria are deliberately not accepted
# from the client: the stored causal row identifies both the target and cutoff.
_FIXED_RESOURCES = {
    "deployment_removed": "deployment",
    "deployment_member_moved": "deployment",
    "pool_deleted": "pool",
}
_RECOVERABLE = {*_FIXED_RESOURCES, "deployment_configuration", "deployment"}
_RESOURCES = ("deployment", "pool")

_PRIOR = """
SELECT * FROM events
WHERE deployment_id = ? AND seq < ?
  AND (
    kind IN ('deployment_created', 'deployment_removed', 'pool_deleted')
    OR (kind = 'job' AND json_extract(data, '$.operation') = 'shared_deployment_import'
        AND json_extract(data, '$.state') = 'SUCCEEDED')
  )
  AND (
    kind = ?
    OR (kind = 'deployment_created' AND json_extract(data, '$.resource') = ?)
    OR (kind = 'job' AND ? = 'deployment')
  )
ORDER BY seq DESC LIMIT 1
"""

_CASCADE = """
SELECT 1 FROM events
WHERE seq > ? AND seq < ? AND (
    (kind = 'delete' AND json_extract(data, '$.kind') = 'models'
     AND json_type(data, '$.deployment_ids') = 'array'
     AND EXISTS (
       SELECT 1 FROM json_each(events.data, '$.deployment_ids')
       WHERE type = 'text' AND value = ?
     ))
    OR
    (kind = 'pool_deleted' AND json_type(data, '$.member_ids') = 'array'
     AND EXISTS (
       SELECT 1 FROM json_each(events.data, '$.member_ids')
       WHERE type = 'text' AND value = ?
     ))
)
AND kind IN ('delete', 'pool_deleted')
LIMIT 1
"""


def _resources(kind, data):
    explicit = data.get("resource")
    known = _FIXED_RESOURCES.get(kind)
    if kind == "deployment_configuration" and isinstance(data.get("members"), list):
        # Legacy configuration events from the pool writer have this shape.
        known = "pool"
    if kind == "deployment" and isinstance(data.get("alias"), str):
        # This legacy shape identifies the individual-member enable endpoint.
        known = "deployment"
    if "resource" in data:
        return (
            (explicit,) if explicit in _RESOURCES and known in (None, explicit) else ()
        )
    return (known,) if known else _RESOURCES


def _as_event(row):
    return dict(row) | {"data": json.loads(row["data"])}


def _recover(connection, source, resource):
    identity = source["deployment_id"]
    cutoff = source["seq"]
    removal = "deployment_removed" if resource == "deployment" else "pool_deleted"
    prior = connection.execute(
        _PRIOR, (identity, cutoff, removal, resource, resource)
    ).fetchone()
    if prior is None or prior["kind"] == removal:
        # A removal without a newer explicit creation is an incarnation
        # boundary. Do not recover an older deployment with a reused ID.
        return None
    if (
        resource == "deployment"
        and connection.execute(
            _CASCADE, (prior["seq"], cutoff, identity, identity)
        ).fetchone()
    ):
        return None
    return _as_event(prior)


def lookup(store, sequences):
    """Resolve bounded candidates against a single read-only SQLite snapshot."""
    requested = tuple(dict.fromkeys(sequences))
    if not requested:
        return {}
    if len(requested) > MAX_ORIGIN_LOOKUPS or any(
        type(seq) is not int or not 0 < seq <= MAX_EVENT_SEQ for seq in requested
    ):
        raise ValueError("Invalid event origin lookup")
    placeholders = ",".join("?" for _ in requested)
    origins = {}
    with store.connect() as connection:
        connection.execute("PRAGMA query_only = ON")
        connection.execute("BEGIN")
        sources = connection.execute(
            f"SELECT * FROM events WHERE seq IN ({placeholders})", requested
        )
        for source in sources:
            if (
                source["kind"] not in _RECOVERABLE
                or not isinstance(source["deployment_id"], str)
                or not source["deployment_id"]
            ):
                continue
            resources = _resources(source["kind"], json.loads(source["data"]))
            matches = [
                origin
                for resource in resources
                if (origin := _recover(connection, source, resource)) is not None
            ]
            if len(matches) == 1:
                origins[str(source["seq"])] = matches[0]
    return origins
