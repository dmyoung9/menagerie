import asyncio
import hashlib

import httpx
import pytest
from dashboard_client import cold_read, dashboard_token

from controlplane import model_storage, storage_usage, templates
from controlplane.api import create_app
from controlplane.store import Store

pytestmark = pytest.mark.skipif(
    not storage_usage.partial_cleanup_supported(), reason="dir fd required"
)
REV = "a" * 40
CONTENT = b"synthetic-model"


def inventory(tmp_path, fmt="gguf", *, split=False):
    store = Store(tmp_path / "state")
    cache = store.root / "models" / "hf"
    repo = cache / "models--example--test"
    snapshot = repo / "snapshots" / REV
    snapshot.mkdir(parents=True)
    (repo / "blobs").mkdir()
    (cache / ".locks" / repo.name).mkdir(parents=True)
    names = (
        ["model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"]
        if fmt == "safetensors"
        else ["model-00001-of-00002.gguf", "model-00002-of-00002.gguf"]
        if split
        else ["weights.gguf"]
    )
    digests = {}
    for i, name in enumerate(names):
        data = CONTENT + bytes([i])
        digest = hashlib.sha256(data).hexdigest()
        digests[name] = digest
        blob = repo / "blobs" / digest
        blob.write_bytes(data)
        pointer = snapshot / name
        pointer.symlink_to(blob)
        store.put(
            "downloaded_file",
            {
                "id": "weight-" + str(i),
                "name": name,
                "repo": "example/test",
                "source_revision": REV,
                "sha256": digest,
                "status": "downloaded",
                "local_path": str(pointer),
                "registered_artifact_id": "model",
            },
        )
    metadata = (
        {"file_sha256": digests}
        if fmt == "safetensors"
        else (
            {
                "shards": [
                    {"path": str(snapshot / n), "size": len(CONTENT) + 1} for n in names
                ]
            }
            if split
            else {}
        )
    )
    model = store.put(
        "artifact",
        {
            "id": "model",
            "name": "Fixture",
            "format": fmt,
            "source": "huggingface",
            "repo": "example/test",
            "source_revision": REV,
            "local_path": str(
                snapshot if fmt == "safetensors" else snapshot / names[0]
            ),
            "metadata": metadata,
        },
    )
    return store, model, snapshot, names


@pytest.mark.parametrize(
    ("fmt", "split"), [("gguf", False), ("gguf", True), ("safetensors", True)]
)
async def test_remove_and_restore_exact_weights_preserves_identity(
    tmp_path, fmt, split
):
    store, model, snapshot, names = inventory(tmp_path, fmt, split=split)
    config = snapshot / "config.json"
    config.write_text("{}")
    deployment = store.put(
        "deployment",
        {
            "id": "saved",
            "name": "Saved deployment",
            "state": "STOPPED",
            "profile_snapshot": {"artifact_id": "model"},
        },
    )
    preview, _, _ = model_storage.plan(store, model)
    assert preview["deployments"] == ["Saved deployment"]
    assert model_storage.remove(store, model, preview["token"])["removed"] == len(names)
    assert config.is_file() and not any((snapshot / name).is_file() for name in names)
    assert store.get("artifact", "model")["storage_missing"]
    assert store.get("deployment", "saved") == deployment

    class Jobs:
        def __init__(self, store):
            self.store = store

        def progress(self, *args):
            pass

        async def transfer(
            self, ident, method, *, filename, cache_dir, repo_id, revision, report
        ):
            assert repo_id == "example/test" and revision == REV
            pointer = snapshot / filename
            pointer.resolve().write_bytes(CONTENT + bytes([names.index(filename)]))
            return str(pointer)

    await model_storage.restore(Jobs(store), "job", model)
    assert not store.get("artifact", "model").get("storage_missing")
    assert store.get("deployment", "saved") == deployment
    assert all((snapshot / name).is_file() for name in names)
    assert all(row["status"] == "downloaded" for row in store.list("downloaded_file"))


def test_shared_snapshot_external_models_and_stale_reviews_are_protected(tmp_path):
    store, model, snapshot, names = inventory(tmp_path)
    original = snapshot / names[0]
    preview, _, _ = model_storage.plan(store, model)
    second = snapshot.parent / ("b" * 40)
    second.mkdir()
    link = second / names[0]
    link.symlink_to(original.resolve())
    with pytest.raises(ValueError, match="Another model version"):
        model_storage.remove(store, model, preview["token"])
    link.unlink()
    store.put(
        "artifact",
        {
            "id": "another",
            "source": "local",
            "local_path": str(original),
        },
    )
    with pytest.raises(ValueError, match="still uses"):
        model_storage.remove(store, model, preview["token"])
    assert original.is_file()


async def test_review_is_read_only_and_remove_requires_same_origin_token(tmp_path):
    store, _, snapshot, names = inventory(tmp_path)
    app = create_app(store.root)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        root = "/api/models/model/storage/"
        review = (await client.get(root + "removal")).json()
        assert review["available"]
        assert (snapshot / names[0]).is_file()
        remove = root + "remove?token=" + review["plan"]["token"]
        assert (await client.post(remove, json={})).status_code == 403
        token = await dashboard_token(client)
        headers = {"Origin": origin, "X-Menagerie-Token": token}
        result = await client.post(remove, json={}, headers=headers)
        assert result.status_code == 200, result.text
        assert result.json()["removed"] == 1


async def test_model_inventory_uses_repository_weight_names_not_blob_identifiers(
    tmp_path,
):
    store, model, snapshot, names = inventory(tmp_path)
    row = store.get("downloaded_file", "weight-0")
    store.put(
        "downloaded_file",
        row
        | {
            "id": "draft",
            "name": "draft.gguf",
            "role": "draft-head",
        },
    )
    store.put(
        "downloaded_file",
        row
        | {
            "id": "wrong-revision",
            "name": "wrong.gguf",
            "source_revision": "b" * 40,
        },
    )
    store.put(
        "downloaded_file",
        row
        | {
            "id": "not-a-repo-filename",
            "name": "/external/cache/file.gguf",
        },
    )
    app = create_app(store.root)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8017"
    ) as client:
        for path in ("/api/models", "/api/registry/models"):
            models = (await client.get(path)).json()
            assert models[0]["weight_files"] == names
            assert models[0]["local_path"] == model["local_path"]


async def test_combined_review_removes_managed_files_only_when_requested(tmp_path):
    store, _, snapshot, names = inventory(tmp_path)
    app = create_app(store.root)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        csrf = await dashboard_token(client)
        endpoint = "/api/models/model/library-removal"
        plan = (await client.get(endpoint)).json()
        assert plan["files"]["bytes"] == len(CONTENT) + 1
        assert (snapshot / names[0]).exists()
        headers = {"Origin": origin, "X-Menagerie-Token": csrf}
        bad = await client.post(
            endpoint,
            params={"token": plan["token"], "file_token": "1" * 64},
            json={},
            headers=headers,
        )
        assert bad.status_code in (400, 409)
        assert (snapshot / names[0]).exists()
        assert store.get("artifact", "model")
        res = await client.post(
            endpoint,
            params={"token": plan["token"], "file_token": plan["files"]["token"]},
            json={},
            headers=headers,
        )
        assert res.status_code == 200, res.text
        assert res.json()["disk_files_preserved"] is False
        assert res.json()["removed_bytes"] == len(CONTENT) + 1
        assert not (snapshot / names[0]).exists()
        with pytest.raises(KeyError):
            store.get("artifact", "model")


def _companion(store, snapshot, ident, name, role="projector"):
    digest = hashlib.sha256(ident.encode()).hexdigest()
    blob = snapshot.parents[1] / "blobs" / digest
    blob.write_bytes(ident.encode())
    pointer = snapshot / name
    pointer.symlink_to(blob)
    store.put(
        "downloaded_file",
        {
            "id": ident,
            "name": name,
            "role": role,
            "repo": "example/test",
            "source_revision": REV,
            "sha256": digest,
            "status": "downloaded",
            "local_path": str(pointer),
        },
    )
    return pointer


def test_batch_keeps_referenced_companion_and_removes_weights_as_one_group(tmp_path):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    kept = _companion(store, snapshot, "used", "mmproj-q8.gguf")
    removable = _companion(store, snapshot, "unused", "draft-q4.gguf", "draft-head")
    deployment = store.put(
        "deployment",
        {
            "id": "saved",
            "name": "Example",
            "state": "STOPPED",
            "profile_snapshot": {"artifact_id": "model", "projector": str(kept)},
        },
    )
    selection = ["weights", "used", "unused"]
    preview, _ = model_storage.batch_plan(store, model, selection)
    assert {row["id"] for row in preview["allowed"]} == {"weights", "unused"}
    assert [row["id"] for row in preview["blocked"]] == ["used"]
    with pytest.raises(ValueError, match="file set changed"):
        model_storage.batch_remove(store, model, selection, "0" * 64)
    assert all((snapshot / name).is_file() for name in names)
    result = model_storage.batch_remove(store, model, selection, preview["token"])
    assert result["removed"] == 3 and result["skipped"] == 0
    assert kept.is_file() and not removable.is_file()
    assert all(not (snapshot / name).is_file() for name in names)
    assert len(store.get("artifact", "model")["storage_missing"]) == 2
    assert store.get("deployment", "saved") == deployment


def test_batch_rechecks_companion_references_after_review(tmp_path):
    store, model, snapshot, _ = inventory(tmp_path)
    pointer = _companion(store, snapshot, "companion", "mmproj.gguf")
    preview, _ = model_storage.batch_plan(store, model, ["companion"])
    assert preview["allowed"]
    store.put("profile", {"id": "reference", "projector": str(pointer)})
    with pytest.raises(ValueError, match="file set changed"):
        model_storage.batch_remove(store, model, ["companion"], preview["token"])
    assert pointer.is_file()


@pytest.mark.parametrize("shared", [False, True])
async def test_file_removal_api_review_is_read_only_and_execution_rechecks_idle(
    tmp_path,
    shared,
):
    store, _, snapshot, _ = inventory(tmp_path)
    pointer = _companion(store, snapshot, "companion", "mmproj.gguf")
    payload = (
        _publish_shared(store, pointer, "b" * 64)[1] if shared else pointer.resolve()
    )
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        csrf = await dashboard_token(client)
        headers = {"Origin": origin, "X-Menagerie-Token": csrf}
        base = "/api/models/model/storage/"
        preview = await client.post(
            base + "file-removal", json=["companion"], headers=headers
        )
        assert preview.status_code == 200, preview.text
        assert pointer.is_file()
        token = preview.json()["token"]
        store.put("job", {"id": "busy", "state": "RUNNING"})
        blocked = await client.post(
            base + "remove-files",
            params={"token": token},
            json=["companion"],
            headers=headers,
        )
        assert blocked.status_code == 409 and pointer.is_file()
        store.put("job", {"id": "busy", "state": "SUCCEEDED"})
        done = await client.post(
            base + "remove-files",
            params={"token": token},
            json=["companion"],
            headers=headers,
        )
        assert done.status_code == 200, done.text
        assert done.json()["removed"] == 1 and not pointer.is_file()
        assert done.json()["bytes"] == len(b"companion") and not payload.exists()
        assert (await client.get("/api/models")).json()[0]["companion_files"][0][
            "status"
        ] == "not_downloaded"


def _publish_shared(store, pointer, xet_hash):
    shared = pytest.importorskip("huggingface_hub.utils._shared_blobs")
    alias = pointer.resolve()
    hub = store.root / "models" / "hf"
    assert shared.publish_blob_to_shared_store(
        blob_path=alias,
        xet_hash=xet_hash,
        cache_dir=hub,
        expected_size=alias.stat().st_size,
    )
    return alias, pointer.resolve()


def test_shared_companion_delete_reclaims_last_copy(tmp_path):
    store, model, snapshot, names = inventory(tmp_path)
    projector = _companion(store, snapshot, "projector", "mmproj.gguf")
    alias, payload = _publish_shared(store, projector, "b" * 64)
    review, _ = model_storage.batch_plan(store, model, ["projector"])
    assert review["allowed"] == [
        {"id": "projector", "name": "mmproj.gguf", "bytes": payload.stat().st_size}
    ]
    result = model_storage.batch_remove(store, model, ["projector"], review["token"])
    assert result == {"removed": 1, "bytes": len(b"projector"), "skipped": 0}
    assert not alias.is_symlink()
    assert not projector.exists() and not payload.exists()
    assert (snapshot / names[0]).is_file()
    assert store.get("downloaded_file", "projector")["status"] == "not_downloaded"


@pytest.mark.parametrize("recorded", [True, False])
def test_delete_shared_companion_does_not_break_another_repo(tmp_path, recorded):
    store, model, snapshot, _ = inventory(tmp_path)
    projector = _companion(store, snapshot, "projector", "mmproj.gguf")
    alias, payload = _publish_shared(store, projector, "b" * 64)
    other_repo = snapshot.parents[2] / "models--example--other"
    another = other_repo / "snapshots" / REV / "projector.gguf"
    another.parent.mkdir(parents=True)
    other_alias = other_repo / "blobs" / ("1" * 64)
    other_alias.parent.mkdir()
    other_alias.symlink_to(payload)
    another.symlink_to(other_alias)
    if recorded:
        store.put(
            "downloaded_file",
            {
                "id": "another-projector",
                "status": "downloaded",
                "local_path": str(another),
            },
        )
    review, _ = model_storage.batch_plan(store, model, ["projector"])
    assert review["allowed"][0]["bytes"] == 0
    result = model_storage.batch_remove(store, model, ["projector"], review["token"])
    assert result == {"removed": 1, "bytes": 0, "skipped": 0}
    assert not alias.is_symlink() and not projector.exists()
    assert another.read_bytes() == b"projector"
    assert payload.is_file()


def test_shared_companion_cannot_delete_alias_used_by_deployment(tmp_path):
    store, model, snapshot, _ = inventory(tmp_path)
    projector = _companion(store, snapshot, "projector", "mmproj.gguf")
    alias, payload = _publish_shared(store, projector, "b" * 64)
    review, _ = model_storage.batch_plan(store, model, ["projector"])
    assert review["allowed"]
    store.put(
        "deployment",
        {"id": "in-use", "name": "Fixture vision", "projector": str(projector)},
    )
    with pytest.raises(ValueError, match="file set changed"):
        model_storage.batch_remove(store, model, ["projector"], review["token"])
    blocked, _ = model_storage.batch_plan(store, model, ["projector"])
    assert blocked["blocked"][0]["deployments"] == [
        {"id": "in-use", "name": "Fixture vision"}
    ]
    assert projector.is_file() and alias.is_symlink() and payload.is_file()


def test_shared_weights_group_marks_model_for_restore(tmp_path):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    _, payload = _publish_shared(store, snapshot / names[0], "b" * 64)
    review, _, _ = model_storage.plan(store, model)
    assert review["bytes"] == (len(CONTENT) + 1) * 2
    result = model_storage.remove(store, model, review["token"])
    assert result == {"removed": 2, "bytes": (len(CONTENT) + 1) * 2, "skipped": 0}
    assert not payload.exists()
    assert set(store.get("artifact", "model")["storage_missing"]) == {
        "weight-0",
        "weight-1",
    }


@pytest.mark.parametrize("batch", [False, True])
def test_embedded_template_provenance_does_not_pin_its_own_weights(tmp_path, batch):
    store, model, snapshot, names = inventory(tmp_path)
    pointer = snapshot / names[0]
    _, payload = _publish_shared(store, pointer, "b" * 64)
    content = "{{ messages }}"
    model = store.put(
        "artifact",
        model
        | {
            "local_path": str(payload),
            "metadata": {"tokenizer.chat_template": content},
        },
    )
    acquire = store.get("downloaded_file", "weight-0")
    store.put("downloaded_file", acquire | {"local_path": str(payload)})
    template = templates.persist_embedded_assets(store, model)[0]

    # Another template, even with identical contents, may be a real user.
    other = store.put("template", template | {"id": "other", "artifact_id": "other"})
    review, _, _ = model_storage.plan(store, model)
    assert review["bytes"] == 0
    store.delete("template", other["id"])

    available = payload.stat().st_size
    if batch:
        review, _ = model_storage.batch_plan(store, model, ["weights"])
        assert review["allowed"][0]["bytes"] == available
        result = model_storage.batch_remove(store, model, ["weights"], review["token"])
    else:
        review, _, _ = model_storage.plan(store, model)
        assert review["bytes"] == available
        result = model_storage.remove(store, model, review["token"])
    assert result == {"removed": 1, "bytes": available, "skipped": 0}
    assert not payload.exists()
    assert store.get("template", template["id"])["content"] == content
    assert store.get("artifact", model["id"])["storage_missing"] == ["weight-0"]


def test_reject_foreign_blob_without_changing_registry(tmp_path):
    store, model, snapshot, _ = inventory(tmp_path)
    projector = _companion(store, snapshot, "projector", "mmproj.gguf")
    alias = projector.resolve()
    unmanaged = tmp_path / "unmanaged"
    unmanaged.write_bytes(b"must stay")
    alias.unlink()
    alias.symlink_to(unmanaged)
    review, _ = model_storage.batch_plan(store, model, ["projector"])
    assert not review["allowed"]
    assert review["blocked"] and unmanaged.read_bytes() == b"must stay"
    assert store.get("downloaded_file", "projector")["status"] == "downloaded"


def test_retry_weights_removal_after_only_one_shard_was_unlinked(tmp_path):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    original = model_storage.plan(store, model)[0]
    # Simulate the persisted restore point and a partial unlink.
    model = store.put("artifact", model | {"storage_missing": ["weight-0", "weight-1"]})
    for row in store.list("downloaded_file"):
        store.put("downloaded_file", row | {"status": "not_downloaded"})
    (snapshot / names[0]).resolve().unlink()
    review = model_storage.plan(store, model)[0]
    assert 0 < review["bytes"] < original["bytes"]
    result = model_storage.remove(store, model, review["token"])
    assert result == {"removed": 1, "bytes": review["bytes"], "skipped": 0}
    assert not (snapshot / names[1]).exists()
    assert store.get("artifact", "model")["storage_missing"] == ["weight-0", "weight-1"]
    with pytest.raises(ValueError, match="No downloaded weights"):
        model_storage.plan(store, store.get("artifact", "model"))


def test_retry_refuses_a_replaced_snapshot_pointer(tmp_path):
    store, model, snapshot, names = inventory(tmp_path)
    model = store.put("artifact", model | {"storage_missing": ["weight-0"]})
    row = store.get("downloaded_file", "weight-0")
    store.put("downloaded_file", row | {"status": "not_downloaded"})
    target = (snapshot / names[0]).resolve().with_name("b" * 64)
    target.write_bytes(b"unrelated")
    (snapshot / names[0]).unlink()
    (snapshot / names[0]).symlink_to(target)
    with pytest.raises(ValueError, match="pinned digest"):
        model_storage.plan(store, model)
    assert target.is_file()


@pytest.mark.parametrize(
    "scenario",
    [
        "match",
        "legacy-no-role",
        "ambiguity",
        "other-revision",
        "wrong-weights",
        "missing",
        "explicit",
    ],
)
async def test_deployable_model_projection_auto_selects_an_exact_managed_projector(
    tmp_path, scenario
):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    deps = []
    for i in range(2 if scenario == "ambiguity" else 1):
        name = f"mmproj-{i}.gguf"
        path = snapshot / name
        if scenario != "missing":
            path.write_bytes(CONTENT)
        deps.append(
            {
                "name": name,
                "kind": "projector",
                "matched_weights": names if scenario != "wrong-weights" else names[:1],
                "modalities": ["image"],
            }
        )
        store.put(
            "downloaded_file",
            {
                "id": name,
                "repo": model["repo"],
                "source_revision": "b" * 40 if scenario == "other-revision" else REV,
                "name": name,
                **({} if scenario == "legacy-no-role" else {"role": "projector"}),
                "status": "downloaded",
                "local_path": str(path),
                "sha256": hashlib.sha256(CONTENT).hexdigest(),
                "size_bytes": len(CONTENT),
            },
        )
    model["metadata"]["discovery"] = {"dependencies": deps}
    if scenario == "explicit":
        model["metadata"]["projector"] = {"name": "existing.gguf"}
    store.put("artifact", model)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)),
        base_url="http://testserver",
    ) as client:
        for endpoint in ("/api/models", "/api/registry/models"):
            models = await cold_read(client, endpoint)
            selected = models[0]["metadata"].get("projector")
            if scenario in {"match", "legacy-no-role"}:
                assert selected["path"] == str(snapshot / "mmproj-0.gguf")
                assert selected["modalities"] == ["image"]
            elif scenario == "explicit":
                assert selected == {"name": "existing.gguf"}
            else:
                assert selected is None
    if scenario != "explicit":
        assert "projector" not in store.get("artifact", model["id"])["metadata"]


async def test_projector_downloaded_later_appears_on_next_registry_read(tmp_path):
    store, model, snapshot, names = inventory(tmp_path)
    name = "mmproj-fixture-Q8_0.gguf"
    path = snapshot / name
    model["metadata"]["discovery"] = {
        "dependencies": [
            {
                "name": name,
                "kind": "projector",
                "matched_weights": names,
                "modalities": ["image"],
            }
        ]
    }
    store.put("artifact", model)
    row = {
        "id": "later-projector",
        "repo": model["repo"],
        "source_revision": REV,
        "name": name,
        "role": "projector",
        "status": "downloading",
        "local_path": str(path),
        "size_bytes": len(CONTENT),
    }
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)),
        base_url="http://testserver",
    ) as client:

        async def attached():
            # The first read after a registry write can exceed the cold-read
            # budget and return stale; retry only stale 200 or busy 503,
            # then assert on the first fresh response.
            while True:
                response = await client.get("/api/registry/models")
                response.raise_for_status()
                if response.status_code == 503:
                    assert response.json() == {
                        "detail": "Dashboard storage is busy; retry shortly"
                    }
                    await asyncio.sleep(0.05)
                elif "x-menagerie-stale" not in response.headers:
                    return response.json()[0]["metadata"].get("projector")
                # stale 200 — retry
                await asyncio.sleep(0.05)

        initial = await cold_read(client, "/api/registry/models")
        assert initial[0]["metadata"].get("projector") is None
        store.put("downloaded_file", row)
        assert await attached() is None
        path.write_bytes(CONTENT)
        row["status"] = "downloaded"
        store.put("downloaded_file", row)
        assert await attached() is None  # Not yet verified.
        row["sha256"] = hashlib.sha256(CONTENT).hexdigest()
        store.put("downloaded_file", row | {"role": "draft-head"})
        assert await attached() is None
        store.put("downloaded_file", row)
        assert (await attached())["path"] == str(path)
        assert "projector" not in store.get("artifact", model["id"])["metadata"]


@pytest.mark.parametrize("split", [False, True])
async def test_remove_retained_weights_after_library_removal(tmp_path, split):
    store, _, snapshot, names = inventory(tmp_path, split=split)
    app = create_app(store.root)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        library = "/api/models/model/library-removal"
        plan = (await client.get(library)).json()
        result = await client.post(
            library, params={"token": plan["token"]}, json={}, headers=headers
        )
        assert result.json()["disk_files_preserved"] is True
        assert all((snapshot / name).exists() for name in names)
        row = next(
            item
            for item in (await client.get("/api/storage")).json()["items"]
            if item.get("model_id") == "model"
        )
        assert row["kind"] == "retained-weights"
        assert sorted(row["files"]) == sorted(names)

        endpoint = "/api/storage/models/model"
        preview = await client.get(endpoint + "/removal")
        assert preview.status_code == 200, preview.text
        plan = preview.json()
        assert plan["bytes"] == len(names) * (len(CONTENT) + 1)
        assert plan["will_stop"] == []
        assert all((snapshot / name).exists() for name in names)
        result = await client.post(
            endpoint + "/remove",
            params={"token": plan["token"]},
            json={},
            headers=headers,
        )
        assert result.status_code == 200, result.text
        assert result.json()["bytes"] == plan["bytes"]
        assert all(not (snapshot / name).exists() for name in names)
        assert not any(
            item.get("model_id") == "model"
            for item in (await client.get("/api/storage")).json()["items"]
        )
        with pytest.raises(KeyError):
            store.get("artifact", "model")


def test_detached_review_rejects_existing_saved_reference(tmp_path):
    store, _, snapshot, names = inventory(tmp_path)
    store.delete("artifact", "model")
    artifact = model_storage.detached_artifact(store, "model")
    store.put("profile", {"id": "saved", "weights": str(snapshot / names[0])})
    with pytest.raises(ValueError, match="still uses these weights"):
        model_storage.plan(store, artifact, detached=True)
    assert (snapshot / names[0]).exists()


def test_detached_embedded_template_does_not_pin_shared_weights(tmp_path):
    store, model, snapshot, names = inventory(tmp_path)
    pointer = snapshot / names[0]
    _, payload = _publish_shared(store, pointer, "b" * 64)
    model = store.put(
        "artifact",
        model
        | {
            "local_path": str(payload),
            "metadata": {"tokenizer.chat_template": "{{ messages }}"},
        },
    )
    row = store.get("downloaded_file", "weight-0")
    store.put("downloaded_file", row | {"local_path": str(payload)})
    template = templates.persist_embedded_assets(store, model)[0]
    store.delete("artifact", model["id"])
    model = model_storage.detached_artifact(store, model["id"])
    review, _, _ = model_storage.plan(store, model, detached=True)
    assert review["bytes"] == payload.stat().st_size
    assert (
        model_storage.remove(store, model, review["token"], detached=True)["bytes"]
        == review["bytes"]
    )
    assert not pointer.exists()
    assert store.get("template", template["id"])["content"] == "{{ messages }}"


async def test_unrelated_loaded_model_does_not_prevent_library_file_removal(tmp_path):
    store, _, snapshot, names = inventory(tmp_path)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        store.put(
            "deployment",
            {
                "id": "other",
                "state": "READY",
                "profile_snapshot": {"artifact_id": "other"},
            },
        )
        store.put(
            "job",
            {"id": "another-download", "state": "RUNNING", "repo": "other/repository"},
        )
        endpoint = "/api/models/model/library-removal"
        plan = (await client.get(endpoint)).json()
        assert plan["files"]["bytes"] > 0
        res = await client.post(
            endpoint,
            params={"token": plan["token"], "file_token": plan["files"]["token"]},
            json={},
            headers=headers,
        )
        assert res.status_code == 200, res.text
        assert not (snapshot / names[0]).exists()
        assert store.get("deployment", "other")["state"] == "READY"


async def test_storage_can_remove_model_and_files_without_a_missing_entry(tmp_path):
    store, _, snapshot, names = inventory(tmp_path)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        endpoint = "/api/storage/models/model"
        plan = (await client.get(endpoint + "/removal")).json()
        res = await client.post(
            endpoint + "/remove",
            params={"token": plan["token"], "delete_model": True},
            json={},
            headers=headers,
        )
        assert res.status_code == 200, res.text
        assert res.json()["model_removed"]
        assert (await client.get("/api/models")).json() == []
        assert not (snapshot / names[0]).exists()


async def test_storage_cleanup_reviews_and_removes_managed_downloads_and_missing_entries(
    tmp_path,
):
    store, _, snapshot, names = inventory(tmp_path)
    companion = _companion(store, snapshot, "companion", "mmproj.gguf")
    path = snapshot / names[0]
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        endpoint = "/api/storage/model-cleanup"
        review = (await client.get(endpoint)).json()
        assert {row["type"] for row in review["targets"]} == {"weights"}
        assert path.exists() and companion.exists()

        # An unrelated state change doesn't invalidate the review, but a selected
        # file's dependency changing does, before any files are removed.
        store.put("profile", {"id": "pending-projector", "path": str(companion)})
        stale = await client.post(
            endpoint,
            params={"token": review["token"]},
            json=[row["id"] for row in review["targets"]],
            headers=headers,
        )
        assert stale.status_code == 409 and path.is_file() and companion.is_file()
        store.delete("profile", "pending-projector")
        storage = "/api/storage/models/model"
        individual = (await client.get(storage + "/removal")).json()
        res = await client.post(
            storage + "/remove",
            params={"token": individual["token"]},
            json=[row["id"] for row in review["targets"]],
            headers=headers,
        )
        assert (
            res.status_code == 200 and store.get("artifact", "model")["storage_missing"]
        )

        review = (await client.get(endpoint)).json()
        assert {row["type"] for row in review["targets"]} == {"missing", "companion"}, (
            review
        )
        res = await client.post(
            endpoint,
            params={"token": review["token"]},
            json=[row["id"] for row in review["targets"]],
            headers=headers,
        )
        assert res.status_code == 200, res.text
        assert res.json() == {"removed": 2, "bytes": len(b"companion"), "errors": []}
        assert not companion.exists()
        assert (await client.get("/api/models")).json() == []


async def test_library_removal_includes_unused_companion(tmp_path):
    store, _, snapshot, names = inventory(tmp_path)
    companion = _companion(store, snapshot, "companion", "mmproj.gguf")
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        endpoint = "/api/models/model/library-removal"
        plan = (await client.get(endpoint)).json()
        assert plan["files"]["remove"] == ["mmproj.gguf"], plan
        result = await client.post(
            endpoint,
            params={"token": plan["token"], "file_token": plan["files"]["token"]},
            json={},
            headers=headers,
        )
        assert result.status_code == 200, result.text
        assert not (snapshot / names[0]).exists() and not companion.exists()


async def test_delete_model_removes_its_deployment_and_projector(tmp_path):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    own = _companion(store, snapshot, "owned", "mmproj-owned.gguf")
    other = _companion(store, snapshot, "other", "mmproj-other.gguf")
    store.put("profile", {"id": "other-profile", "projector": str(other)})
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        store.put(
            "deployment",
            {
                "id": "mine",
                "name": "My deployment",
                "enabled": True,
                "state": "STOPPED",
                "profile_snapshot": {
                    "artifact_id": model["id"],
                    "config": {"mmproj": str(own)},
                },
            },
        )
        url = "/api/models/model/deletion"
        review = (await client.get(url)).json()
        assert review["blockers"] == [], review
        assert [d["name"] for d in review["deployments"]] == ["My deployment"]
        assert set(review["files"]) == {*names, own.name}
        assert review["kept"] == [other.name]
        result = await client.post(
            url, params={"token": review["token"]}, json={}, headers=headers
        )
        assert result.status_code == 200, result.text
        assert result.json()["deployments_removed"] == ["mine"]
        assert not store.list("artifact") and not store.list("deployment")
        assert all(not (snapshot / name).exists() for name in names)
        assert not own.exists() and other.exists()


def test_delete_imported_single_gguf_without_download_record_or_lock_dir(tmp_path):
    store, model, snapshot, names = inventory(tmp_path)
    pointer = snapshot / names[0]
    model = store.put(
        "artifact",
        model
        | {
            "sha256": hashlib.sha256(pointer.read_bytes()).hexdigest(),
            "local_path": str(pointer.resolve()),
        },
    )
    store.delete("downloaded_file", "weight-0")
    locks = store.root / "models" / "hf" / ".locks"
    (locks / "models--example--test").rmdir()
    locks.rmdir()
    preview, rows, _ = model_storage.plan(store, model)
    assert len(rows) == 1 and rows[0]["revision"] == 0
    assert pointer.is_file() and not locks.exists()  # review is read-only
    result = model_storage.remove(store, model, preview["token"])
    assert result["bytes"] == len(CONTENT) + 1 and not pointer.exists()
    assert store.get("downloaded_file", rows[0]["id"])["status"] == "not_downloaded"


@pytest.mark.parametrize("shared_payload", [False, True])
async def test_storage_names_and_removes_only_selected_unregistered_file(
    tmp_path, shared_payload
):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    first, second = [snapshot / name for name in names]
    if shared_payload:
        _publish_shared(store, first, "b" * 64)
        _publish_shared(store, second, "c" * 64)
    store.delete("artifact", model["id"])
    store.delete("downloaded_file", "weight-0")
    store.delete("downloaded_file", "weight-1")
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        rows = (await client.get("/api/storage")).json()["items"]
        cache = {row["label"]: row for row in rows if row["kind"] == "cached-file"}
        assert set(cache) == set(names)
        assert all(row["description"] == "example/test" for row in cache.values())
        endpoint = f"/api/storage/cached-files/{cache[names[0]]['file_id']}/deletion"
        plan = (await client.get(endpoint)).json()
        assert plan["files"] == [first.name] and first.exists() and second.exists()
        store.put("profile", {"id": "protect", "path": str(first)})
        stale = await client.post(
            endpoint, params={"token": plan["token"]}, json={}, headers=headers
        )
        assert stale.status_code in {400, 409}, stale.text
        assert first.exists()
        store.delete("profile", "protect")
        delete = await client.post(
            endpoint, params={"token": plan["token"]}, json={}, headers=headers
        )
        assert delete.status_code == 200, delete.text
        assert delete.json()["bytes"] == len(CONTENT) + 1
        assert not first.exists() and second.exists()


async def test_storage_can_select_one_of_two_orphan_files_in_bulk(tmp_path):
    store, model, snapshot, names = inventory(tmp_path, split=True)
    store.delete("artifact", model["id"])
    store.delete("downloaded_file", "weight-0")
    store.delete("downloaded_file", "weight-1")
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        endpoint = "/api/storage/model-cleanup"
        review = (await client.get(endpoint)).json()
        assert len(review["targets"]) == 2
        only = next(row["id"] for row in review["targets"] if row["label"] == names[1])
        invalid = await client.post(
            endpoint, params={"token": review["token"]}, json=[], headers=headers
        )
        assert invalid.status_code == 400
        result = await client.post(
            endpoint, params={"token": review["token"]}, json=[only], headers=headers
        )
        assert result.status_code == 200, result.text
        assert result.json()["removed"] == 1
        assert (snapshot / names[0]).exists() and not (snapshot / names[1]).exists()


@pytest.mark.parametrize("state, allowed", [("STOPPED", True), ("READY", False)])
async def test_retained_download_ignores_deleted_member_only_if_runtime_is_stopped(
    tmp_path, state, allowed
):
    store, model, snapshot, names = inventory(tmp_path)
    store.delete("artifact", model["id"])
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store.root)), base_url=origin
    ) as client:
        headers = {"Origin": origin, "X-Menagerie-Token": await dashboard_token(client)}
        store.put(
            "deployment",
            {
                "id": "remaining",
                "name": "Other model",
                "state": state,
                "profile_snapshot": {"artifact_id": "other"},
            },
        )
        store.put(
            "deployment_set",
            {
                "id": "runtime",
                "name": "Prism",
                "member_ids": ["remaining"],
            },
        )
        store.put(
            "applied",
            {
                "id": "runtime",
                "rows": [
                    {"id": "deleted-member", "data": {"artifact_id": model["id"]}},
                ],
            },
        )
        path = "/api/storage/models/model"
        review = await client.get(path + "/removal")
        if not allowed:
            assert review.status_code == 409 and (snapshot / names[0]).is_file()
            return
        assert review.status_code == 200, review.text
        result = await client.post(
            path + "/remove",
            params={"token": review.json()["token"]},
            json={},
            headers=headers,
        )
        assert result.status_code == 200, result.text
        assert not (snapshot / names[0]).exists()
        assert store.get("deployment", "remaining")["state"] == state
