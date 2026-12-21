"""Stage 3: independent repository acquisition.

The repository manifest endpoint and the per-file inventory download job,
with no live runtime and no network. The HF API and the file downloads are
faked at the client / SDK boundaries, matching the Stage-1
(repo, revision, name) identity contract.
"""

import asyncio
import hashlib
import json
import sqlite3
import struct
from contextlib import closing, contextmanager
from types import SimpleNamespace

import httpx
import pytest
from dashboard_client import dashboard_token

from controlplane import jobs as jobs_module
from controlplane import manifests
from controlplane.api import create_app
from controlplane.store import Store

Jobs = jobs_module.Jobs


REPO = "org/model"
SHA = "a" * 40
CACHE = "/cache/"


def hf_file(name, size=100, verified=True):
    """A file row from ``hf_files``. When ``verified`` its sha256 equals what
    the mocked ``adapters.file_hash`` will return for the cache path, so the
    download's checksum verification passes exactly as it would for real
    bytes. ``verified=False`` gives ``sha256=None`` (no metadata to check)."""
    sha = hashlib.sha256((CACHE + name).encode()).hexdigest() if verified else None
    return {"name": name, "size": size, "sha256": sha}


def _file_hash():
    """A synchronous ``adapters.file_hash`` stand-in (called via
    ``asyncio.to_thread`` by the job). Deterministic on the path."""

    def fh(path):
        return hashlib.sha256(str(path).encode()).hexdigest()

    return fh


def hf_files_factory(files):
    """A ``Jobs.hf_files`` stand-in. Must take ``(self, repo, revision)`` because
    it replaces a bound instance method on the class via monkeypatch."""

    async def hf_files(self, repo, revision="main"):
        return {"repo": repo, "revision": SHA, "files": files}

    return hf_files


def make_jobs(tmp_path, files, monkeypatch):
    """A bare ``Jobs`` over an isolated ``Store``, with ``hf_files`` faked.
    The store doubles as the manager's store so job rows can be seeded."""
    store = Store(tmp_path / "state")
    monkeypatch.setattr(jobs_module.Jobs, "hf_files", hf_files_factory(files))
    return Jobs(SimpleNamespace(store=store)), store


def complete_ids(manifest):
    return [g["id"] for g in manifest["groups"] if g["complete"]]


async def test_interrupted_file_can_be_retried(tmp_path, monkeypatch):
    jobs, store = make_jobs(
        tmp_path, [hf_file("weights.gguf", verified=False)], monkeypatch
    )
    job = store.put("job", {"id": "interrupted", "state": "RUNNING"})

    def interrupt(**kwargs):
        raise asyncio.CancelledError()

    monkeypatch.setattr(jobs_module, "hf_hub_download", interrupt)
    with pytest.raises(asyncio.CancelledError):
        await jobs.download_files(job["id"], REPO, SHA, ["weights.gguf"])
    assert store.list("downloaded_file")[0]["status"] == "failed"
    monkeypatch.setattr(
        jobs_module, "hf_hub_download", lambda **kwargs: str(tmp_path / "weights.gguf")
    )
    result = await jobs.download_files(job["id"], REPO, SHA, ["weights.gguf"])
    assert result["downloaded"] == 1 and result["skipped"] == 0


# ---------------------------------------------------------------------------
# Per-file independent download job
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_unbundled_weights_and_companions_remain_file_inventory(
    tmp_path, monkeypatch
):
    files = [
        hf_file("model.safetensors"),
        hf_file("mmproj.gguf"),
        hf_file("config.json", verified=False),
    ]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    monkeypatch.setattr(
        jobs_module, "hf_hub_download", lambda **kw: f"{CACHE}{kw['filename']}"
    )
    monkeypatch.setattr(jobs_module.adapters, "file_hash", _file_hash())

    manifest = manifests.build_manifest(REPO, SHA, files)
    job = store.put("job", {"id": "df1", "name": "df", "state": "QUEUED"})
    result = await jobs.download_files(job["id"], REPO, SHA, complete_ids(manifest))

    assert result["downloaded"] == 3
    assert result["failed"] == 0
    rows = {r["name"]: r for r in store.list("downloaded_file")}
    assert set(rows) == {"model.safetensors", "mmproj.gguf", "config.json"}
    assert all(r["status"] == "downloaded" for r in rows.values())
    # Verified bytes matched the repository metadata; unknown-sha bytes pass.
    assert rows["model.safetensors"]["sha256"]
    assert rows["config.json"]["sha256"] is None
    assert rows["model.safetensors"]["local_path"] == CACHE + "model.safetensors"
    # Unidentified safetensors files and companions are not complete models.
    # Acquisition never creates or enables a deployment.
    assert store.list("artifact") == []
    assert store.list("deployment") == []
    # Deterministic (repo, revision, path) identity.
    assert rows["model.safetensors"]["id"] == jobs_module.downloaded_file_id(
        REPO, SHA, "model.safetensors"
    )


@pytest.mark.asyncio
async def test_download_files_partial_success(tmp_path, monkeypatch):
    files = [hf_file("a.bin"), hf_file("b.bin"), hf_file("c.bin", verified=False)]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    monkeypatch.setattr(jobs_module.adapters, "file_hash", _file_hash())

    calls = []

    def hf_hub_download(**kw):
        fn = kw["filename"]
        calls.append(fn)
        if fn == "b.bin":
            raise OSError("simulated upstream failure")
        return f"{CACHE}{fn}"

    monkeypatch.setattr(jobs_module, "hf_hub_download", hf_hub_download)

    manifest = manifests.build_manifest(REPO, SHA, files)
    job = store.put("job", {"id": "df2", "name": "df", "state": "QUEUED"})
    result = await jobs.download_files(job["id"], REPO, SHA, complete_ids(manifest))

    # Partial success: b.bin fails, a.bin and c.bin succeed.
    assert result["downloaded"] == 2
    assert result["failed"] == 1
    assert result["skipped"] == 0
    rows = {r["name"]: r for r in store.list("downloaded_file")}
    assert rows["a.bin"]["status"] == "downloaded"
    assert rows["c.bin"]["status"] == "downloaded"
    assert rows["b.bin"]["status"] == "failed"
    assert rows["b.bin"]["error"]
    assert rows["b.bin"]["local_path"] is None
    # Every requested file was attempted, in selection order.
    assert calls == ["a.bin", "b.bin", "c.bin"]


@pytest.mark.asyncio
async def test_download_files_reacquire_skips_downloaded(tmp_path, monkeypatch):
    files = [hf_file("a.bin"), hf_file("b.bin")]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    monkeypatch.setattr(jobs_module.adapters, "file_hash", _file_hash())

    b_attempts = {"n": 0}
    calls = []

    def hf_hub_download(**kw):
        fn = kw["filename"]
        calls.append(fn)
        # b.bin fails on its first attempt only and succeeds on retry.
        if fn == "b.bin":
            b_attempts["n"] += 1
            if b_attempts["n"] == 1:
                raise OSError("simulated upstream failure")
        return f"{CACHE}{fn}"

    monkeypatch.setattr(jobs_module, "hf_hub_download", hf_hub_download)

    manifest = manifests.build_manifest(REPO, SHA, files)
    job = store.put("job", {"id": "df3", "name": "df", "state": "QUEUED"})

    # First run: a.bin succeeds, b.bin fails.
    first = await jobs.download_files(job["id"], REPO, SHA, complete_ids(manifest))
    assert first["downloaded"] == 1 and first["failed"] == 1

    rows = {r["name"]: r for r in store.list("downloaded_file")}
    assert rows["a.bin"]["status"] == "downloaded"
    assert rows["b.bin"]["status"] == "failed"

    # Retry with the same selection: re-acquires only the failed file and
    # never retransfers completed bytes.
    second = await jobs.download_files(job["id"], REPO, SHA, complete_ids(manifest))
    assert second["downloaded"] == 1 and second["skipped"] == 1
    rows = {r["name"]: r for r in store.list("downloaded_file")}
    assert rows["a.bin"]["status"] == "downloaded"
    assert rows["b.bin"]["status"] == "downloaded"
    assert calls.count("a.bin") == 1  # a.bin exactly once
    assert calls.count("b.bin") == 2  # b.bin: failed, then succeeded on retry


@pytest.mark.asyncio
async def test_download_files_deterministic_id_no_duplicates(tmp_path, monkeypatch):
    files = [hf_file("x.bin", verified=False)]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    monkeypatch.setattr(
        jobs_module, "hf_hub_download", lambda **kw: f"{CACHE}{kw['filename']}"
    )

    manifest = manifests.build_manifest(REPO, SHA, files)
    gid = complete_ids(manifest)[0]
    job = store.put("job", {"id": "df4", "name": "df", "state": "QUEUED"})
    for _ in range(3):
        await jobs.download_files(job["id"], REPO, SHA, [gid])

    rows = store.list("downloaded_file")
    # Three re-acquisitions -> still exactly one row (deterministic id).
    assert len(rows) == 1
    assert rows[0]["status"] == "downloaded"
    assert rows[0]["id"] == jobs_module.downloaded_file_id(REPO, SHA, "x.bin")


@pytest.mark.asyncio
async def test_download_files_stale_selection_rejected(tmp_path, monkeypatch):
    files = [hf_file("x.bin", verified=False)]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    job = store.put("job", {"id": "df5", "name": "df", "state": "QUEUED"})
    # A selection referencing a file/bundle absent at this revision is rejected.
    with pytest.raises(ValueError, match="not present at this revision"):
        await jobs.download_files(job["id"], REPO, SHA, ["bundle-ghost"])


# ---------------------------------------------------------------------------
# Repository manifest endpoint
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_manifest_endpoint_groups_files_status_and_selection(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)
    store = app.state.store
    files = [
        hf_file("model.safetensors"),
        {"name": "model.safetensors.index.json", "size": 50, "sha256": None},
        hf_file("config.json", verified=False),
    ]
    monkeypatch.setattr(jobs_module.Jobs, "hf_files", hf_files_factory(files))
    # Seed one acquired file so per-file local status surfaces.
    seed = manifests.downloaded_file_record(
        REPO, SHA, "config.json", status="downloaded"
    )
    seed["id"] = jobs_module.downloaded_file_id(REPO, SHA, "config.json")
    store.put("downloaded_file", seed)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as c:
        token = await dashboard_token(c)
        headers = {"X-Menagerie-Token": token}
        bundle_map = {"BundleA": ["model.safetensors"]}
        manifest = manifests.build_manifest(REPO, SHA, files, bundle_map)
        bundle_gid = [
            g["id"] for g in manifest["groups"] if g["kind"] == "safetensors"
        ][0]

        # No selection: file list and groups carry per-file local status.
        r = await c.post(
            "/api/downloads/manifest",
            json={"repo": REPO, "bundle_map": bundle_map},
            headers=headers,
        )
        body = r.json()
        assert r.status_code == 200
        assert body["revision"] == SHA
        assert {f["name"] for f in body["files"]} == {
            "model.safetensors",
            "model.safetensors.index.json",
            "config.json",
        }
        assert body["groups"]
        assert any(
            g["id"] == bundle_gid and g["kind"] == "safetensors" for g in body["groups"]
        )
        by_name = {f["name"]: f for f in body["files"]}
        assert by_name["config.json"]["status"] == "downloaded"
        assert by_name["model.safetensors"]["status"] == "not_downloaded"
        # The seeded file's local path/error surface through the row.
        assert by_name["config.json"]["local_path"] is None
        assert by_name["config.json"]["error"] is None

        # With a selection: required / pending / retry computed server-side.
        r2 = await c.post(
            "/api/downloads/manifest",
            json={
                "repo": REPO,
                "bundle_map": bundle_map,
                "selected": [bundle_gid, "config.json"],
            },
            headers=headers,
        )
        body2 = r2.json()
        assert sorted(body2["required_files"]) == ["config.json", "model.safetensors"]
        # config.json already acquired -> only model.safetensors is pending.
        assert body2["pending"] == ["model.safetensors"]
        assert body2["retry_targets"] == []
        # Selection is validated and echoed order-preserving.
        assert body2["selected"] == [bundle_gid, "config.json"]


@pytest.mark.asyncio
async def test_manifest_endpoint_stale_selection_conflict(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    monkeypatch.setattr(
        jobs_module.Jobs,
        "hf_files",
        hf_files_factory([hf_file("x.bin", verified=False)]),
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as c:
        token = await dashboard_token(c)
        r = await c.post(
            "/api/downloads/manifest",
            json={"repo": REPO, "selected": ["bundle-ghost"]},
            headers={"X-Menagerie-Token": token},
        )
        assert r.status_code == 409


@pytest.mark.asyncio
async def test_manifest_endpoint_requires_token(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    monkeypatch.setattr(
        jobs_module.Jobs,
        "hf_files",
        hf_files_factory([hf_file("x.bin", verified=False)]),
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as c:
        r = await c.post("/api/downloads/manifest", json={"repo": REPO})
        assert r.status_code == 403


@pytest.mark.asyncio
async def test_download_files_endpoint_requires_selection_and_sha(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)
    monkeypatch.setattr(
        jobs_module.Jobs,
        "hf_files",
        hf_files_factory([hf_file("x.bin", verified=False)]),
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as c:
        token = await dashboard_token(c)
        headers = {"X-Menagerie-Token": token}
        # Empty selection -> 400.
        r = await c.post(
            "/api/downloads/files",
            json={"repo": REPO, "revision": SHA, "selected": []},
            headers=headers,
        )
        assert r.status_code == 400
        # Non-sha revision -> 400 (must be the resolved sha from the manifest).
        r = await c.post(
            "/api/downloads/files",
            json={"repo": REPO, "revision": "main", "selected": ["x.bin"]},
            headers=headers,
        )
        assert r.status_code == 400


@pytest.mark.parametrize("split", [False, True])
async def test_complete_download_is_installed_and_recovery_respects_removal(
    tmp_path, monkeypatch, split
):
    names = (
        ["model-00001-of-00002.gguf", "model-00002-of-00002.gguf"]
        if split
        else ["model.gguf"]
    )
    weights = b"GGUF" + struct.pack("<IQQ", 3, 0, 0)
    digest = hashlib.sha256(weights).hexdigest()
    files = [{"name": n, "size": len(weights), "sha256": digest} for n in names]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    calls = []

    def download(**kw):
        calls.append(kw["filename"])
        path = tmp_path / kw["filename"]
        path.write_bytes(weights)
        return str(path)

    monkeypatch.setattr(jobs_module, "hf_hub_download", download)
    job = store.put("job", {"id": "install", "state": "RUNNING"})
    manifest = manifests.build_manifest(REPO, SHA, files)
    await jobs.download_files(job["id"], REPO, SHA, complete_ids(manifest))
    (artifact,) = store.list("artifact")
    assert artifact["source"] == "huggingface"
    assert artifact["repo"] == REPO and artifact["source_revision"] == SHA
    assert artifact["format"] == "gguf"
    assert artifact["size_bytes"] == len(weights) * len(names)
    assert store.list("deployment") == []
    if split:
        assert [s["name"] for s in artifact["metadata"]["shards"]] == names
    assert all(
        r["registered_artifact_id"] == artifact["id"]
        for r in store.list("downloaded_file")
    )

    # The ordinary Installed API now exposes the artifact and its detail data.
    app = create_app(store.root)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        models = (await client.get("/api/registry/models")).json()
        assert models[0]["id"] == artifact["id"]
        token = await dashboard_token(client)
        removed = await client.post(
            f"/api/registry/models/{artifact['id']}/delete",
            json={},
            headers={"X-Menagerie-Token": token},
        )
        assert removed.status_code == 200
    await jobs.recover_downloaded_models()
    assert store.list("artifact") == []
    # Acquiring a different file from the same repo must not resurrect it either.
    files.append(hf_file("notes.txt", verified=False))
    await jobs.download_files(job["id"], REPO, SHA, ["notes.txt"])
    assert store.list("artifact") == []
    # Explicitly downloading again re-registers cached bytes, without transfers.
    await jobs.download_files(job["id"], REPO, SHA, complete_ids(manifest))
    assert len(store.list("artifact")) == 1
    assert calls == names + ["notes.txt"]


async def test_legacy_inventory_recovery_excludes_partial_and_companion(
    tmp_path, monkeypatch
):
    jobs, store = make_jobs(tmp_path, [], monkeypatch)
    weights = b"GGUF" + struct.pack("<IQQ", 3, 0, 0)
    for name in ["model.gguf", "partial-00001-of-00002.gguf", "mmproj.gguf"]:
        path = tmp_path / name
        path.write_bytes(weights)
        jobs._set_file(REPO, SHA, name, status="downloaded", local_path=str(path))
    await jobs.recover_downloaded_models()
    (artifact,) = store.list("artifact")
    assert artifact["name"] == "model"
    await jobs.recover_downloaded_models()
    assert len(store.list("artifact")) == 1


async def test_failed_shard_stays_uninstalled_until_retry(tmp_path, monkeypatch):
    names = ["model-00001-of-00002.gguf", "model-00002-of-00002.gguf"]
    files = [hf_file(n, verified=False) for n in names]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    calls = []

    def download(**kw):
        name = kw["filename"]
        calls.append(name)
        if name == names[1] and calls.count(name) == 1:
            raise OSError("Synthetic failure")
        path = tmp_path / name
        path.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 0))
        return str(path)

    monkeypatch.setattr(jobs_module, "hf_hub_download", download)
    job = store.put("job", {"id": "retry", "state": "RUNNING"})
    selected = complete_ids(manifests.build_manifest(REPO, SHA, files))
    first = await jobs.download_files(job["id"], REPO, SHA, selected)
    assert first["failed"] == 1 and not store.list("artifact")
    await jobs.recover_downloaded_models()
    assert not store.list("artifact")
    await jobs.download_files(job["id"], REPO, SHA, selected)
    assert len(store.list("artifact")) == 1
    assert calls.count(names[0]) == 1


async def test_safetensors_bundle_is_registered_only_when_complete(
    tmp_path, monkeypatch
):
    names = [
        "config.json",
        "model.safetensors",
        "tokenizer_config.json",
        "chat_template.jinja",
    ]
    jobs, store = make_jobs(
        tmp_path, [hf_file(n, verified=False) for n in names], monkeypatch
    )
    bundle_map = {"Model snapshot": names}
    calls = []

    async def metadata(repo, revision):
        return {
            "repo": repo,
            "revision": revision,
            "pipeline_tag": "text-generation",
            "files": [hf_file(n, verified=False) for n in names],
            "contents": {"chat_template.jinja": "synthetic published template"},
        }

    jobs.hf_files = metadata

    def download(**kw):
        name = kw["filename"]
        calls.append(name)
        path = tmp_path / "snapshot" / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(
            '{"model_type":"synthetic"}'
            if name == "config.json"
            else '{"chat_template":"synthetic template"}'
            if name.endswith(".json")
            else "synthetic weights"
        )
        return str(path)

    monkeypatch.setattr(jobs_module, "hf_hub_download", download)
    job = store.put("job", {"id": "snapshot", "state": "RUNNING"})
    await jobs.download_files(
        job["id"], REPO, SHA, ["bundle-Model snapshot"], bundle_map
    )
    (artifact,) = store.list("artifact")
    assert artifact["format"] == "safetensors"
    assert artifact["architecture"] == "synthetic"
    assert artifact["name"] == REPO
    assert artifact["metadata"]["pipeline_tag"] == "text-generation"
    assert store.list("template")
    published = next(t for t in store.list("template") if t["kind"] == "published")
    assert (
        jobs_module.Path(published["file_path"]).read_text()
        == "synthetic published template"
    )
    await jobs.download_files(
        job["id"], REPO, SHA, ["bundle-Model snapshot"], bundle_map
    )
    assert len(store.list("artifact")) == 1
    assert len(calls) == 4


@pytest.mark.parametrize("indexed", [False, True])
async def test_catalog_identifies_snapshot_without_absorbing_other_weights(
    tmp_path, monkeypatch, indexed
):
    weights = (
        ["model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"]
        if indexed
        else ["model.safetensors"]
    )
    names = ["config.json", "tokenizer_config.json", "adapter.safetensors", *weights]
    if indexed:
        names.append("model.safetensors.index.json")
    monkeypatch.setattr(
        jobs_module,
        "HfApi",
        lambda: SimpleNamespace(
            model_info=lambda *a, **kw: SimpleNamespace(
                sha=SHA,
                siblings=[
                    SimpleNamespace(rfilename=n, size=100, lfs=None) for n in names
                ],
            )
        ),
    )

    def response(request):
        body = (
            {"weight_map": {str(i): n for i, n in enumerate(weights)}}
            if request.url.path.endswith("index.json")
            else {}
        )
        return httpx.Response(200, text=json.dumps(body))

    async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
        jobs = Jobs(SimpleNamespace(store=Store(tmp_path / "state"), client=client))
        metadata = await jobs.hf_files(REPO, SHA)
        assert set(metadata["bundle_map"]["Model snapshot"]) == set(names) - {
            "adapter.safetensors"
        }
        manifest = await jobs.manifest(REPO, SHA)
        snapshot = next(g for g in manifest["groups"] if g["kind"] == "safetensors")
        assert snapshot["complete"]
        assert "adapter.safetensors" not in snapshot["required"]


async def test_installed_companions_come_from_pinned_inventory(tmp_path):
    app = create_app(tmp_path / "state")
    store = app.state.store
    store.put(
        "artifact",
        {
            "id": "model",
            "name": "model",
            "format": "gguf",
            "source": "huggingface",
            "repo": REPO,
            "source_revision": SHA,
            "metadata": {"general.file_type": 2},
            "quantization": "2",
        },
    )
    jobs = Jobs(SimpleNamespace(store=store))
    for repo, revision, name in [
        (REPO, SHA, "vision.mmproj"),
        (REPO, SHA, "missing-mmproj.gguf"),
        (REPO, "b" * 40, "wrong-revision-mmproj.gguf"),
        ("other/repo", SHA, "wrong-repo-mmproj.gguf"),
        (REPO, SHA, "unrelated.gguf"),
    ]:
        path = tmp_path / name
        if not name.startswith("missing"):
            path.write_bytes(b"synthetic companion")
        jobs._set_file(
            repo,
            revision,
            name,
            status="downloaded",
            local_path=str(path),
            size_bytes=19,
        )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        for endpoint in ["/api/models", "/api/registry/models"]:
            (model,) = (await client.get(endpoint)).json()
            assert model["quantization_label"] == "Q4_0"
            assert model["quantization"] == "2"
            companions = {f["name"]: f for f in model["companion_files"]}
            assert set(companions) == {"vision.mmproj", "missing-mmproj.gguf"}
            assert companions["vision.mmproj"]["status"] == "downloaded"
            assert companions["missing-mmproj.gguf"]["status"] == "missing"


@pytest.mark.parametrize("swap", [False, True])
async def test_manifest_marks_only_verified_local_content_aliases(
    tmp_path, monkeypatch, swap
):
    source_name, alias_name = "draft.gguf", "MTP/draft-Q8_0.gguf"
    if swap:
        source_name, alias_name = alias_name, source_name
    path = tmp_path / "blob"
    contents = b"verified"
    path.write_bytes(contents)
    digest = hashlib.sha256(contents).hexdigest()
    size = len(contents)
    jobs, _ = make_jobs(
        tmp_path,
        [
            {"name": source_name, "size": size, "sha256": digest},
            {"name": alias_name, "size": size, "sha256": digest},
            hf_file("different.gguf", size),
            hf_file("unverified.gguf", size, verified=False),
        ],
        monkeypatch,
    )

    def record(revision, sha=digest):
        jobs._set_file(
            REPO,
            revision,
            source_name,
            status="downloaded",
            local_path=str(path),
            sha256=sha,
        )

    async def aliases():
        manifest = await jobs.manifest(REPO, SHA, selected=[alias_name])
        files = {f["name"]: f for f in manifest["files"]}
        assert files[alias_name]["status"] == "not_downloaded"
        assert files[alias_name]["local_path"] is None
        assert manifest["pending"] == [alias_name]
        assert jobs._get_file(REPO, SHA, alias_name) is None
        return {f["name"] for f in files.values() if f.get("available_locally")}

    record("b" * 40)
    assert await aliases() == set()
    record(SHA, "0" * 64)
    assert await aliases() == set()
    record(SHA)
    assert await aliases() == {alias_name}
    path.write_bytes(b"truncated-or-replaced")
    assert await aliases() == set()
    path.unlink()
    assert await aliases() == set()


@pytest.mark.parametrize("snapshot", [False, True])
async def test_acquisition_reads_each_unchanged_weight_once(
    tmp_path, monkeypatch, snapshot
):
    name = "model.safetensors" if snapshot else "model.gguf"
    payload = b"fixture weights" if snapshot else b"GGUF" + struct.pack("<IQQ", 3, 0, 0)
    inputs = {name: payload}
    if snapshot:
        inputs["config.json"] = b'{"model_type":"synthetic"}'
    files = [
        {"name": n, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        for n, data in inputs.items()
    ]
    jobs, store = make_jobs(tmp_path, files, monkeypatch)
    reads = []
    original_hash = jobs_module.adapters.file_hash

    def cache_download(**kwargs):
        path = tmp_path / "snapshot" / kwargs["filename"]
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(inputs[path.name])
        return str(path)

    def counted_hash(path):
        reads.append(jobs_module.Path(path).name)
        return original_hash(path)

    monkeypatch.setattr(jobs_module, "hf_hub_download", cache_download)
    monkeypatch.setattr(jobs_module.adapters, "file_hash", counted_hash)
    job = store.put("job", {"id": "verify-once", "state": "RUNNING"})
    bundle_map = {"Snapshot": list(inputs)} if snapshot else {}
    selected = ["bundle-Snapshot"] if snapshot else [name]
    await jobs.download_files(job["id"], REPO, SHA, selected, bundle_map)
    (artifact,) = store.list("artifact")
    assert reads.count(name) == 1
    if snapshot:
        assert artifact["metadata"]["file_sha256"][name] == files[0]["sha256"]
    else:
        assert artifact["sha256"] == files[0]["sha256"]


def test_acquisition_rehashes_replaced_bytes(tmp_path):
    path = tmp_path / "fixture.bin"
    path.write_bytes(b"old")
    checksums = jobs_module._AcquisitionChecksums()
    assert checksums.digest(path) == hashlib.sha256(b"old").hexdigest()
    other = tmp_path / "replacement"
    other.write_bytes(b"new")
    other.replace(path)
    assert checksums.digest(path) == hashlib.sha256(b"new").hexdigest()


async def test_direct_safetensors_download_uses_only_the_resolved_bundle(tmp_path):
    app = create_app(tmp_path / "state")
    jobs = Jobs(app.state.manager)
    shards = ["model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"]
    names = sorted(["config.json", "model.safetensors.index.json", *shards])
    unrelated = "adapter_model.safetensors"
    cache = tmp_path / "snapshot"
    cache.mkdir()
    contents = {
        "config.json": b'{"model_type":"test"}',
        "model.safetensors.index.json": b"{}",
        shards[0]: b"first shard",
        shards[1]: b"second shard",
        unrelated: b"unrelated cached weights",
    }
    for name, content in contents.items():
        (cache / name).write_bytes(content)
    incomplete = False

    async def metadata(repo, revision):
        return {
            "repo": repo,
            "revision": revision,
            "pipeline_tag": "text-generation",
            "files": [
                {
                    "name": name,
                    "size": len(content),
                    "sha256": hashlib.sha256(content).hexdigest(),
                }
                for name, content in contents.items()
                if not incomplete or name != shards[1]
            ],
            "bundle_map": {"Model snapshot": names},
        }

    calls = []

    async def transfer(_ident, method, **options):
        assert method == "snapshot"
        calls.append(options["allow_patterns"])
        return cache

    jobs.hf_files = metadata
    jobs.transfer = transfer
    store = app.state.store
    job = store.put("job", {"id": "snapshot", "state": "RUNNING"})
    artifact = await jobs.download(job["id"], REPO, SHA, "__safetensors__")
    assert calls == [names]
    assert artifact["metadata"]["pipeline_tag"] == "text-generation"
    assert set(artifact["metadata"]["file_sha256"]) == set(names)
    assert artifact["size_bytes"] == sum(len(contents[name]) for name in names)

    incomplete = True
    with pytest.raises(ValueError, match="No complete indexed safetensors snapshot"):
        await jobs.download(job["id"], REPO, SHA, "__safetensors__")
    assert calls == [names]
    await app.state.manager.close()


async def test_batch_records_manifest_paths_in_live_jobs_and_completed_events(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path / "state")
    first_name, second_name = "folder/config.json", "folder/readme.md"
    names = [first_name, second_name]
    monkeypatch.setattr(
        Jobs,
        "hf_files",
        hf_files_factory([hf_file(name, verified=False) for name in names]),
    )
    entered, release = asyncio.Event(), asyncio.Event()

    async def transfer(self, ident, method, *, filename, **options):
        if filename == second_name:
            raise RuntimeError("fixture failure")
        entered.set()
        await release.wait()
        path = tmp_path / "downloaded-config"
        path.write_text("{}")
        return path

    async def register(self, *args, **kwargs):
        return []

    # These tiny transfer fixtures exercise progress, not the real disk
    # reserve; the checkout running CI can itself be low on disk.
    monkeypatch.setattr(
        Jobs,
        "_download_destination",
        lambda self, destination, required: destination.mkdir(
            parents=True, exist_ok=True
        ),
    )
    monkeypatch.setattr(Jobs, "transfer", transfer)
    monkeypatch.setattr(Jobs, "_register_downloaded_models", register)

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            token = await dashboard_token(client)
            response = await client.post(
                "/api/downloads/files",
                headers={"X-Menagerie-Token": token},
                json={
                    "repo": REPO,
                    "revision": SHA,
                    "selected": ["bundle-Fixture"],
                    "bundle_map": {"Fixture": names},
                },
            )
            assert response.status_code == 200, response.text
            ident = response.json()["id"]
            await asyncio.wait_for(entered.wait(), 5)
            running = (await client.get("/api/registry/jobs")).json()
            assert (
                next(job for job in running if job["id"] == ident)["file_names"]
                == names
            )
            release.set()
            async with asyncio.timeout(5):
                while not (
                    events := [
                        e["data"]
                        for e in app.state.store.events()
                        if e["kind"] == "job" and e["data"].get("id") == ident
                    ]
                ):
                    await asyncio.sleep(0.02)
            assert events[0]["file_names"] == names
            assert events[0]["failed_file_count"] == 1
            assert events[0]["state"] == "FAILED"
            finished = app.state.store.get("job", ident)
            assert finished["state"] == "FAILED"
            assert finished["progress"] == "Partial download"
            assert finished["file_names"] == names
            assert [f["name"] for f in finished["result"]["files"]] == names
    finally:
        release.set()
        await app.state.manager.close()


async def test_gated_repository_cannot_start_downloads(tmp_path, monkeypatch):

    jobs, _ = make_jobs(tmp_path, [hf_file("weights.gguf")], monkeypatch)

    async def gated(self, repo, revision):
        return {
            "revision": revision,
            "gated": "manual",
            "pipeline_tag": "image-text-to-text",
            "likes": 120,
            "downloads": 3200,
            "tags": ["gguf"],
            "files": [hf_file("weights.gguf")],
        }

    async def unexpected(*args, **kwargs):
        pytest.fail("The gated download must not start a worker")

    monkeypatch.setattr(Jobs, "hf_files", gated)
    monkeypatch.setattr(Jobs, "transfer", unexpected)
    manifest = await jobs.manifest(REPO, SHA)
    assert manifest["gated"] == "manual"
    assert manifest["revision"] == SHA
    assert manifest["pipeline_tag"] == "image-text-to-text"
    assert manifest["likes"] == 120
    assert manifest["downloads"] == 3200
    assert manifest["tags"] == ["gguf"]
    with pytest.raises(ValueError, match="Hugging Face access is required"):
        await jobs.download_files("job", REPO, SHA, ["weights.gguf"])
    with pytest.raises(ValueError, match="Hugging Face access is required"):
        await jobs.download("job", REPO, SHA, "weights.gguf")


def test_legacy_all_failed_selected_file_job_is_not_reported_as_complete(
    tmp_path, monkeypatch
):
    jobs, _ = make_jobs(tmp_path, [], monkeypatch)
    old = {
        "id": "legacy",
        "state": "SUCCEEDED",
        "operation": "download_files",
        "progress": "Complete",
        "result": {
            "downloaded": 0,
            "failed": 1,
            "files": [{"status": "failed", "error": "Cannot access gated repo"}],
        },
    }
    result = jobs.dashboard_jobs([old])[0]
    assert result["state"] == "FAILED"
    assert result["progress"] == "Download failed"
    assert result["error"] == jobs_module.GATED_DOWNLOAD
    assert old["state"] == "SUCCEEDED"


async def test_busy_registry_leaves_download_unqueued_and_safe_to_retry(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)
    database = tmp_path / "registry.sqlite3"
    original_connect = Store.connect
    launched = []

    @contextmanager
    def fast_connect(self):
        with original_connect(self) as connection:
            connection.execute("PRAGMA busy_timeout=5")
            yield connection

    def launch(self, row, _action, _context):
        launched.append(row["id"])
        return row

    monkeypatch.setattr(Store, "connect", fast_connect)
    monkeypatch.setattr(Jobs, "_launch_job", launch)
    body = {"repo": REPO, "revision": SHA, "selected": ["weights.gguf"]}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        token = (await client.get("/api/status")).json()["csrf_token"]
        headers = {"X-Menagerie-Token": token}
        with closing(sqlite3.connect(database)) as lock:
            lock.execute("BEGIN IMMEDIATE")
            response = await client.post(
                "/api/downloads/files", json=body, headers=headers
            )
            assert response.status_code == 503
            assert response.headers["retry-after"] == "1"
            assert "No download was started" in response.json()["detail"]
            assert launched == []
            assert (
                lock.execute(
                    "SELECT count(*) FROM objects WHERE kind='job'"
                ).fetchone()[0]
                == 0
            )
            lock.rollback()
        response = await client.post("/api/downloads/files", json=body, headers=headers)
        assert response.status_code == 200
        assert launched == [response.json()["id"]]
