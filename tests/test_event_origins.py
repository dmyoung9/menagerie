"""Exact historical origins, with no event backfill or name-based inference."""

import httpx
import pytest

from controlplane import event_origins
from controlplane.api import create_app
from controlplane.store import Store


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path)


def create(store, ident, name, resource="deployment"):
    return store.event(
        "deployment_created", {"name": name, "resource": resource}, ident
    )


def edit(store, ident, resource="deployment"):
    return store.event(
        "deployment_configuration", {"name": "Renamed", "resource": resource}, ident
    )


def import_job(store, ident, state):
    return store.event(
        "job",
        {
            "name": "Import deployment",
            "operation": "shared_deployment_import",
            "state": state,
        },
        ident,
    )


def test_older_real_origins_are_typed_exact_and_strictly_earlier(store):
    create(store, "wrong-id", "Duplicated name")
    first = create(store, "same-id", "Duplicated name")
    pool = create(store, "same-id", "Pool", "pool")
    imported = import_job(store, "shared", "SUCCEEDED")
    for _ in range(240):
        store.event("collector_recovered", {})
    model_edit = edit(store, "same-id")
    pool_edit = edit(store, "same-id", "pool")
    import_job(store, "shared", "FAILED")
    remove_import = store.event("deployment_removed", {"name": "Shared"}, "shared")
    # A later origin, a mismatched resource, and a same-name unrelated row
    # must never be used to explain an earlier note.
    early = edit(store, "later")
    create(store, "later", "Renamed")
    unknown = edit(store, "not-created")
    ambiguous = store.event("deployment", {"enabled": True}, "same-id")
    impossible_type = store.event("pool_deleted", {"resource": "deployment"}, "same-id")

    origins = event_origins.lookup(
        store,
        [
            model_edit,
            pool_edit,
            remove_import,
            early,
            unknown,
            first,
            ambiguous,
            impossible_type,
        ],
    )
    assert {int(seq): row["seq"] for seq, row in origins.items()} == {
        model_edit: first,
        pool_edit: pool,
        remove_import: imported,
    }


def test_lookup_does_not_backfill_or_infer_origins_from_revisions(store):
    old = store.put("deployment", {"id": "id", "name": "Initial alpha"})
    store.put("deployment", old | {"name": "Renamed alpha"})
    store.put("deployment_set", {"id": "id", "name": "Pool with same ID"})
    model_edit = edit(store, "id")
    pool_edit = edit(store, "id", "pool")
    events = store.events()
    history = store.history("deployment", "id")

    assert event_origins.lookup(store, [model_edit, pool_edit]) == {}
    assert store.events() == events
    assert store.history("deployment", "id") == history


@pytest.mark.parametrize("cascade", ["direct", "pool", "model"])
def test_removal_boundary_rejects_stale_origins_until_real_recreation(store, cascade):
    ident = "reused"
    store.put("deployment", {"id": ident, "name": "First incarnation"})
    create(store, ident, "First incarnation")
    if cascade == "direct":
        store.event("deployment_removed", {"name": "First incarnation"}, ident)
    elif cascade == "pool":
        store.event(
            "pool_deleted",
            {"members": ["First incarnation"], "member_ids": [ident]},
            "parent-pool",
        )
    else:
        store.event(
            "delete", {"kind": "models", "deployment_ids": [ident]}, "artifact-id"
        )
    store.delete("deployment", ident)
    store.put("deployment", {"id": ident, "name": "Recreated without origin"})
    stale = edit(store, ident)
    retry = import_job(store, ident, "SUCCEEDED")
    later = edit(store, ident)
    assert event_origins.lookup(store, [stale, later])[str(later)]["seq"] == retry
    assert str(stale) not in event_origins.lookup(store, [stale, later])


def test_names_in_legacy_pool_cascade_cannot_end_some_other_deployment(store):
    start = create(store, "id", "Repeated name")
    store.event("pool_deleted", {"members": ["Repeated name"]}, "unrelated")
    seq = edit(store, "id")
    assert event_origins.lookup(store, [seq])[str(seq)]["seq"] == start


def test_origin_and_cascade_queries_use_indexed_ranges(store):
    with store.connect() as connection:
        relevant = connection.execute(
            "EXPLAIN QUERY PLAN " + event_origins._PRIOR,
            ("id", 100, "deployment_removed", "deployment", "deployment"),
        ).fetchall()
        cascade = connection.execute(
            "EXPLAIN QUERY PLAN " + event_origins._CASCADE,
            (0, 100, "id", "id"),
        ).fetchall()
    assert any(
        "SEARCH" in row["detail"] and "events_origin_identity" in row["detail"]
        for row in relevant
    )
    assert any(
        "SEARCH" in row["detail"] and "events_origin_cascade" in row["detail"]
        for row in cascade
    )


async def test_events_origin_route_is_bounded_and_omits_misses(tmp_path):
    app = create_app(tmp_path)
    store = app.state.store
    origin = create(store, "one", "Origin")
    first, absent = edit(store, "one"), edit(store, "two")
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            response = await client.get(
                "/api/events/origins", params=[("seq", first), ("seq", absent)]
            )
            assert response.status_code == 200, response.text
            assert set(response.json()["origins"]) == {str(first)}
            assert response.json()["origins"][str(first)]["seq"] == origin
            for seq in (-1, 0, 2**53):
                bad = await client.get("/api/events/origins", params={"seq": seq})
                assert bad.status_code == 422
            too_many = await client.get(
                "/api/events/origins", params=[("seq", first)] * 51
            )
            assert too_many.status_code == 422
            foreign = await client.get(
                "/api/events/origins",
                params={"seq": first},
                headers={"Origin": "https://other.example"},
            )
            assert foreign.status_code == 403
    finally:
        await app.state.manager.client.aclose()
