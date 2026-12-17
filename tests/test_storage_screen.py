import httpx
import pytest
from dashboard_client import dashboard_token
from test_model_storage import CONTENT, _companion, inventory

from controlplane import storage_usage
from controlplane.api import create_app

pytestmark = pytest.mark.skipif(
    not storage_usage.partial_cleanup_supported(), reason="dir fd required"
)


async def test_storage_screen_reports_named_files_and_removes_only_reviewed_weights(
    tmp_path,
):
    store, model, snapshot, names = inventory(tmp_path)
    partial = snapshot.parents[1] / "blobs" / ("f" * 64 + ".1234abcd.incomplete")
    partial.write_bytes(b"unfinished")
    cache = store.root / "cache" / "huggingface"
    cache.mkdir(parents=True)
    (cache / "metadata.json").write_bytes(b"catalog")
    app = create_app(store.root)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        items = (await client.get("/api/storage")).json()["items"]
        weights = next(i for i in items if i["kind"] == "weights")
        assert weights["files"] == ["weights.gguf"]
        assert weights["bytes"] == len(CONTENT) + 1
        assert next(i for i in items if i["kind"] == "partial")["bytes"] == 10
        assert next(i for i in items if i["kind"] == "cache")["bytes"] == 7
        assert str(store.root) not in str(items)

        path = "/api/storage/models/model"
        plan = (await client.get(path + "/removal")).json()
        assert plan["bytes"] == weights["bytes"]
        assert plan["will_stop"] == []
        url = path + "/remove?token="
        assert (await client.post(url + plan["token"], json={})).status_code == 403
        csrf = await dashboard_token(client)
        headers = {"Origin": origin, "X-Menagerie-Token": csrf}
        assert (
            await client.post(url + "0" * 64, json={}, headers=headers)
        ).status_code == 409
        assert (snapshot / names[0]).is_file()
        result = await client.post(url + plan["token"], json={}, headers=headers)
        assert result.status_code == 200, result.text
        assert result.json()["bytes"] == weights["bytes"]
        assert not (snapshot / names[0]).exists()
        assert partial.is_file()
        assert store.get("artifact", "model")["storage_missing"] == ["weight-0"]
        assert store.get("artifact", "model")["id"] == model["id"]
        after = (await client.get("/api/storage")).json()["items"]
        assert all(row["bytes"] > 0 for row in after)
        assert not any(
            row.get("model_id") == model["id"] and row["kind"] in {"missing", "weights"}
            for row in after
        )
        assert next(i for i in after if i["kind"] == "partial")["bytes"] == 10
    await app.state.manager.client.aclose()


@pytest.mark.parametrize("cascade", [False, True])
async def test_storage_review_stops_only_the_confirmed_idle_deployment(
    tmp_path, monkeypatch, cascade
):
    store, _, snapshot, names = inventory(tmp_path)
    app = create_app(store.root)
    manager = app.state.manager
    stopped = []

    def unit(ident):
        d = store.get("deployment", ident)
        return {
            "id": ident,
            "members": [d],
            "member_ids": [ident],
            "name": d["name"],
            "revision": d["revision"],
            "multi_model": False,
        }

    async def stop(ident, reason):
        assert manager.lock.locked() and (snapshot / names[0]).is_file()
        stopped.append(ident)
        d = store.get("deployment", ident)
        store.put("deployment", d | {"state": "STOPPED"})

    monkeypatch.setattr(manager, "unit", unit)
    monkeypatch.setattr(manager, "_stop_unit_locked", stop)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        csrf = await dashboard_token(client)
        store.put(
            "deployment",
            {
                "id": "related",
                "name": "Related",
                "state": "READY",
                "profile_snapshot": {"artifact_id": "model"},
            },
        )
        store.put(
            "deployment",
            {
                "id": "unrelated",
                "name": "Other model",
                "state": "READY",
                "profile_snapshot": {"artifact_id": "other"},
            },
        )
        headers = {"Origin": origin, "X-Menagerie-Token": csrf}
        path = "/api/storage/models/model"
        plan = (await client.get(path + "/removal")).json()
        assert plan["will_stop"] == ["Related"]
        assert not stopped

        manager.inflight["related"] = 1
        url = path + "/remove?token=" + plan["token"]
        if cascade:
            url += "&delete_deployments=true"
        assert (await client.post(url, json={}, headers=headers)).status_code == 409
        assert not stopped and (snapshot / names[0]).is_file()

        manager.inflight.pop("related")
        result = await client.post(url, json={}, headers=headers)
        assert result.status_code == 200, result.text
        assert stopped == ["related"]
        if cascade:
            assert result.json()["deployments_removed"] == ["related"]
            assert not any(d["id"] == "related" for d in store.list("deployment"))
        else:
            assert store.get("deployment", "related")["state"] == "STOPPED"
        assert store.get("artifact", "model")["storage_missing"] == ["weight-0"]
        assert store.get("deployment", "unrelated")["state"] == "READY"
        assert not (snapshot / names[0]).is_file()
    await manager.client.aclose()


async def test_stopped_runtime_history_blocks_only_when_the_member_still_exists(
    tmp_path,
):
    store, _, snapshot, names = inventory(tmp_path)
    history = {
        "id": "old-pool",
        "rows": [{"id": "old", "data": {"artifact_id": "model"}}],
    }
    store.put("applied", history)
    app = create_app(store.root)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8017"
    ) as client:
        path = "/api/storage/models/model/removal"
        review = await client.get(path)
        assert review.status_code == 200, review.text
        assert review.json()["bytes"] > 0
        store.put("deployment_set", {"id": "old-pool", "member_ids": []})
        review = await client.get(path)
        assert review.status_code == 200, review.text
        assert review.json()["bytes"] > 0
        store.put(
            "deployment",
            {
                "id": "old",
                "name": "Existing model",
                "state": "STOPPED",
                "profile_snapshot": {"artifact_id": "other"},
            },
        )
        store.put("deployment_set", {"id": "old-pool", "member_ids": ["old"]})
        blocked = await client.get(path)
        assert blocked.status_code == 409
        assert "current deployment" in blocked.json()["error"]
        assert (snapshot / names[0]).is_file()
    await app.state.manager.client.aclose()


async def test_storage_can_remove_a_pinned_projector_after_its_last_model_is_removed(
    tmp_path,
):
    store, _, snapshot, names = inventory(tmp_path)
    pointer = _companion(store, snapshot, "standalone-projector", "mmproj.gguf")
    store.delete("artifact", "model")
    app = create_app(store.root)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        items = (await client.get("/api/storage")).json()["items"]
        row = next(item for item in items if item["kind"] == "companion")
        assert row["model_id"] is None
        assert row["file_id"] == "standalone-projector"
        path = "/api/storage/companions/standalone-projector"
        token = await dashboard_token(client)
        headers = {"Origin": origin, "X-Menagerie-Token": token}
        plan = (await client.get(path + "/removal")).json()
        assert plan["allowed"][0]["bytes"] == pointer.stat().st_size
        url = path + "/remove?token=" + plan["token"]

        store.put("profile", {"id": "still-using-projector", "projector": str(pointer)})
        assert (await client.post(url, json={}, headers=headers)).status_code == 409
        assert pointer.is_file()
        store.delete("profile", "still-using-projector")
        assert (await client.post(url, json={})).status_code == 403
        result = await client.post(url, json={}, headers=headers)
        assert result.status_code == 200, result.text
        assert not pointer.is_file()
        assert (snapshot / names[0]).is_file()
        assert not any(
            item.get("file_id") == row["file_id"]
            for item in (await client.get("/api/storage")).json()["items"]
        )
        assert (
            await client.get("/api/storage/companions/weight-0/removal")
        ).status_code == 400
    await app.state.manager.client.aclose()
