import httpx
import pytest

from controlplane import activity_history
from controlplane.api import create_app
from controlplane.store import Store


def test_history_cursor_merges_ties_and_survives_inserts(tmp_path):
    store = Store(tmp_path / "state")
    with store.transaction() as connection:
        connection.executemany(
            "INSERT INTO events(seq,ts,kind,data) VALUES(?,?,'daemon','{}')",
            [(1, 10), (2, 20), (3, 20), (4, 30)],
        )
        connection.executemany(
            "INSERT INTO requests(id,ts,deployment_id,data) VALUES(?,?,?,'{}')",
            [
                ("a", 20, "local"),
                ("b", 20, "local"),
                ("c", 20, "elsewhere"),
                ("old", 5, "local"),
            ],
        )

    first = activity_history.page(store, None, 2)
    assert [row["seq"] for row in first["events"]] == [4]
    assert [row["id"] for row in first["requests"]] == ["c"]
    assert first["through"] == 20
    store.event("daemon", {})
    cursor = activity_history.decode_cursor(first["next"])
    second = activity_history.page(store, cursor, 2)
    assert [row["id"] for row in second["requests"]] == ["b", "a"]
    third = activity_history.page(
        store, activity_history.decode_cursor(second["next"]), 2
    )
    assert [row["seq"] for row in third["events"]] == [3, 2]
    last = activity_history.page(
        store, activity_history.decode_cursor(third["next"]), 2
    )
    assert [row["seq"] for row in last["events"]] == [1]
    assert [row["id"] for row in last["requests"]] == ["old"]
    assert last["next"] is None

    scoped = activity_history.page(store, None, 1, ["local"], event=1, request="old")
    assert scoped["next"]
    assert 1 in [row["seq"] for row in scoped["events"]]
    assert [row["id"] for row in scoped["requests"]] == ["old"]
    assert (
        activity_history.page(store, None, 10, ["local"], request="c")["requests"][-1][
            "id"
        ]
        == "old"
    )
    assert not activity_history.page(store, None, 10, [])["requests"]


@pytest.mark.parametrize(
    "cursor",
    [
        "null",
        "false",
        "{}",
        "[1,2,3]",
        '[1,"event",0]',
        '[NaN,"event",1]',
        '[0,"request",""]',
    ],
)
def test_history_rejects_invalid_cursor(cursor):
    with pytest.raises(ValueError):
        activity_history.decode_cursor(cursor)


async def test_activity_history_routes_return_bounded_pages_and_incremental_requests(
    tmp_path,
):
    app = create_app(tmp_path)
    store = app.state.store
    with store.transaction() as connection:
        connection.executemany(
            "INSERT INTO requests(id,ts,deployment_id,data) VALUES(?,10,'fixture','{}')",
            [("a",), ("b",), ("c",)],
        )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            invalid = await client.get("/api/events/history", params={"before": "null"})
            assert invalid.status_code == 422
            invalid = await client.get("/api/events/history", params={"limit": 101})
            assert invalid.status_code == 422
            response = await client.get("/api/events/history", params={"limit": 1})
            assert response.status_code == 200, response.text
            first = response.json()
            assert [row["id"] for row in first["requests"]] == ["c"]
            response = await client.get(
                "/api/events/history", params={"before": first["next"], "limit": 2}
            )
            assert [row["id"] for row in response.json()["requests"]] == ["b", "a"]
            newer = await client.get(
                "/api/history/requests",
                params={"limit": 1, "after_ts": 10, "after_id": "a"},
            )
            assert newer.status_code == 200, newer.text
            assert [row["id"] for row in newer.json()] == ["b"]
    finally:
        await app.state.manager.client.aclose()
