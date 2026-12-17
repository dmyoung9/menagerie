import httpx
import pytest
from dashboard_client import dashboard_token

from controlplane import model_removal
from controlplane.api import create_app
from controlplane.manager import Conflict, Manager
from controlplane.store import Store


def example(tmp_path):
    store = Store(tmp_path / "state")
    weights = store.root / "example.gguf"
    weights.touch()
    store.put("artifact", {"id": "target", "local_path": str(weights)})
    store.put("artifact", {"id": "unrelated"})
    for ident, artifact in (
        ("shared", "target"),
        ("other", "unrelated"),
        ("standalone", "target"),
    ):
        store.put(
            "deployment",
            {
                "id": ident,
                "name": ident,
                "state": "STOPPED",
                "profile_snapshot": {"artifact_id": artifact},
            },
        )
    store.put(
        "deployment_set",
        {
            "id": "runtime",
            "name": "Shared runtime",
            "member_ids": ["shared", "other"],
        },
    )
    return store, Manager(store), weights


def test_confirmed_cascade_preserves_runtime_sibling_weights_and_history(tmp_path):
    store, manager, weights = example(tmp_path)
    plan = model_removal.preview(manager, "target")
    assert not plan["blockers"]
    assert {row["id"] for row in plan["deployments"]} == {"shared", "standalone"}
    stem = store.get("deployment", "other")
    assert model_removal.remove(manager, "target", plan["token"]) == {
        "deleted": "target",
        "deployments_removed": ["shared", "standalone"],
        "disk_files_preserved": True,
    }
    assert weights.is_file()
    assert store.get("deployment_set", "runtime")["member_ids"] == ["other"]
    assert store.get("deployment", "other") == stem
    assert store.get("artifact", "unrelated")
    assert len(store.events()) == 3
    with pytest.raises(KeyError):
        store.get("artifact", "target")


def test_live_sibling_pending_changes_and_stale_confirmations_are_protected(tmp_path):
    store, manager, weights = example(tmp_path)
    before = model_removal.preview(manager, "target")
    other = store.get("deployment", "other")
    store.put("deployment", other | {"state": "READY"})
    plan = model_removal.preview(manager, "target")
    assert "Unload" in plan["blockers"][0]
    with pytest.raises(Conflict, match="Unload"):
        model_removal.remove(manager, "target", plan["token"])
    store.put("deployment", other)
    store.put("desired", {"id": "runtime", "rows": []})
    with pytest.raises(Conflict, match="pending"):
        model_removal.remove(
            manager, "target", model_removal.preview(manager, "target")["token"]
        )
    store.delete("desired", "runtime")
    store.put("deployment", store.get("deployment", "shared") | {"name": "changed"})
    with pytest.raises(Conflict, match="changed"):
        model_removal.remove(manager, "target", before["token"])
    assert weights.is_file() and len(store.list("deployment")) == 3
    assert store.get("artifact", "target")


async def test_cascade_route_requires_confirmation_token_and_dashboard_auth(tmp_path):
    app = create_app(tmp_path / "state")
    root = "/api/models/target/library-removal"
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        csrf = await dashboard_token(client)
        store, _, weights = example(tmp_path)
        review = (await client.get(root)).json()
        assert len(review["deployments"]) == 2
        await client.post(root + "?token=" + review["token"], json={})
        assert store.get("artifact", "target")
        headers = {"Origin": origin, "X-Menagerie-Token": csrf}
        assert (await client.post(root, json={}, headers=headers)).status_code == 422
        res = await client.post(
            root + "?token=" + review["token"], json={}, headers=headers
        )
        assert res.status_code == 200, res.text
        assert weights.is_file()
        assert store.get("deployment_set", "runtime")["member_ids"] == ["other"]


async def test_delete_an_idle_deployed_model_stops_runtime_and_keeps_sibling(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path / "state")
    origin = "http://127.0.0.1:8017"
    stops = []

    async def stop(manager, ident, reason, force=False):
        assert not force
        unit = manager.unit(ident)
        stops.append(unit["id"])
        for member in unit["members"]:
            manager.store.put("deployment", member | {"state": "STOPPED"})

    monkeypatch.setattr(Manager, "_stop_unit_locked", stop)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        csrf = await dashboard_token(client)
        store, _, weights = example(tmp_path)
        loaded = store.get("deployment", "shared")
        store.put("deployment", loaded | {"state": "READY"})
        url = "/api/models/target/deletion"
        headers = {"Origin": origin, "X-Menagerie-Token": csrf}
        review = (await client.get(url)).json()
        assert review["blockers"] == []
        assert [row["name"] for row in review["will_stop"]] == ["Shared runtime"]
        assert not stops
        result = await client.post(
            url, params={"token": review["token"]}, headers=headers, json={}
        )
        assert result.status_code == 200, result.text
        assert stops == ["runtime"]
        assert {row["id"] for row in store.list("deployment")} == {"other"}
        assert weights.is_file()
