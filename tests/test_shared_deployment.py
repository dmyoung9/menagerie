"""Portable imports run as daemon jobs, not as browser request side effects."""

import asyncio
import hashlib
from types import SimpleNamespace

import httpx
import pytest

from controlplane import shared_deployment as sharing
from controlplane.api import create_app
from controlplane.jobs import Jobs

REPO = "example/Model"
REV = "a" * 40
DIGEST = "b" * 64
ENGINE_DIGEST = "e" * 64


def body():
    return {
        "name": "Imported Model",
        "share": {
            "v": 2,
            "kind": "deployment",
            "name": "Sender model",
            "model": {"repo": REPO, "revision": REV, "sha256": DIGEST},
            "runtime": {
                "engine": "llama.cpp",
                "source": "llama.cpp",
                "version": "b123",
                "backend": "cpu",
                "sha256": ENGINE_DIGEST,
            },
            "config": {"ctx-size": 8192},
            "policy": {
                "idle_timeout": 300,
                "queue_timeout": 300,
                "priority": 50,
                "allow_eviction": False,
            },
            "omitted": False,
        },
    }


def model(path, digest=DIGEST):
    return {
        "id": "weights",
        "name": "Fixture model",
        "format": "gguf",
        "repo": REPO,
        "source_revision": REV,
        "sha256": digest,
        "local_path": str(path),
        "metadata": {
            "general.architecture": "model",
            "general.name": "Fixture model",
        },
    }


def engine():
    return {
        "id": "engine",
        "name": "Fixture engine",
        "version": "b123",
        "engine": "llama.cpp",
        "execution_kind": "native",
        "trust": True,
        "executable": "/fixture/llama-server",
        "managed": {"source": "llama.cpp", "backend": "cpu", "recipe_id": "recipient"},
        "capabilities": {
            "flags": ["models-preset", "ctx-size"],
            "formats": ["gguf"],
            "mechanisms": {"router": True},
            "sha256": ENGINE_DIGEST,
        },
    }


@pytest.mark.parametrize(
    "config",
    [
        {"mmproj": "/sender/path"},
        {"raw_args": ["--host"]},
        {"temp": True},
        {"ctx-size": 2**30},
    ],
)
def test_portable_input_rejects_unsafe_or_invalid_config(config):
    payload = body()
    payload["share"]["config"] = config
    with pytest.raises(ValueError, match="Unsupported portable deployment setting"):
        sharing.validate(payload)


def test_portable_input_requires_pinned_files_and_rejects_external_sources():
    payload = body()
    payload["share"]["runtime"]["source"] = "https://unknown.example/engine"
    with pytest.raises(ValueError, match="Invalid portable engine"):
        sharing.validate(payload)
    payload = body()
    payload["share"]["model"]["draft"] = {
        "path": "draft/../head.gguf",
        "sha256": DIGEST,
        "flag": "model-draft",
    }
    with pytest.raises(ValueError, match="Invalid portable detached"):
        sharing.validate(payload)


def test_registered_blob_matches_exact_snapshot_weight_not_an_unrelated_file(tmp_path):
    # The download index preserves the Hub snapshot filename while artifact
    # inspection resolves that path to a content-addressed cache blob.
    blob = tmp_path / "blobs" / DIGEST
    blob.parent.mkdir()
    blob.write_bytes(b"fixture")
    snapshot = tmp_path / "snapshots" / REV / "model.gguf"
    snapshot.parent.mkdir(parents=True)
    try:
        snapshot.symlink_to(blob)
    except OSError:
        pytest.skip("platform does not permit file symlinks")
    unrelated = tmp_path / "other.gguf"
    unrelated.write_bytes(blob.read_bytes())

    ref = body()["share"]["model"]
    assert sharing.artifact_matches(model(blob), ref, str(snapshot))
    assert not sharing.artifact_matches(model(blob), ref, str(unrelated))
    assert not sharing.artifact_matches(
        model(blob), ref | {"revision": "c" * 40}, str(snapshot)
    )
    snapshot.unlink()
    assert not sharing.artifact_matches(model(blob), ref, str(snapshot))


@pytest.mark.asyncio
async def test_queue_survives_browser_close_saves_once_and_does_not_activate(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path / "state")
    store = app.state.store
    weights = tmp_path / "weights.gguf"
    weights.write_bytes(b"fixture")
    artifact = store.put("artifact", model(weights))
    runtime = store.put("runtime", engine())
    entered, unblock = asyncio.Event(), asyncio.Event()
    calls = []

    async def acquire(jobs, ident, share):
        jobs.import_step(ident, "Finding exact pinned model files")
        calls.append(ident)
        entered.set()
        await unblock.wait()
        return artifact, runtime, share["config"]

    monkeypatch.setattr(sharing, "acquire", acquire)
    payload = body()
    payload["share"].update(v=3, max_output_tokens=3072)
    url = "/api/shared-deployments/import"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as browser:
        token = (await browser.get("/api/status")).json()["csrf_token"]
        headers = {"X-Menagerie-Token": token}
        first = await browser.post(url, json=payload, headers=headers)
        assert first.status_code == 202
        job_id = first.json()["id"]
        await asyncio.wait_for(entered.wait(), timeout=2)
        duplicate = await browser.post(url, json=payload, headers=headers)
        assert duplicate.json()["id"] == job_id
        assert store.list("deployment") == []
    # The submitting browser no longer has an open client or request.
    unblock.set()
    async with asyncio.timeout(5):
        while store.get("job", job_id)["state"] in {"QUEUED", "RUNNING"}:
            await asyncio.sleep(0.02)
    completed = store.get("job", job_id)
    assert completed["state"] == "SUCCEEDED", completed
    saved = store.get("deployment", completed["result"]["deployment_id"])
    assert saved["enabled"] is True
    assert saved["residency"] == "on-demand"
    assert saved["state"] == "STOPPED"
    assert saved["catalog"]["model"]["limit"]["output"] == 3072
    assert saved["config"] == {"ctx-size": 8192}
    assert saved["runtime_id"] == runtime["id"]
    assert saved["artifact_id"] == artifact["id"]

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as other_browser:
        duplicate = await other_browser.post(url, json=payload, headers=headers)
        assert duplicate.json()["id"] == job_id
        # Simulate daemon crash between atomic save and job final status persistence.
        store.put("job", completed | {"state": "FAILED"}, historical=False)
        retry = await other_browser.post(url, json=payload, headers=headers)
        assert retry.json()["id"] != job_id
        async with asyncio.timeout(5):
            while store.get("job", retry.json()["id"])["state"] in {
                "QUEUED",
                "RUNNING",
            }:
                await asyncio.sleep(0.02)
        assert store.get("job", retry.json()["id"])["state"] == "SUCCEEDED"

    assert len(calls) == 1
    assert len(store.list("deployment")) == 1
    pools = store.list("deployment_set")
    assert len(pools) == 1
    await app.state.manager.close()
    events = store.events()
    origins = [event for event in events if event["kind"] == "deployment_created"]
    assert [
        (event["deployment_id"], event["data"]["resource"]) for event in origins
    ] == [(pools[0]["id"], "pool")]
    assert any(
        event["kind"] == "job"
        and event["deployment_id"] == saved["id"]
        and event["data"]["operation"] == "shared_deployment_import"
        and event["data"]["state"] == "SUCCEEDED"
        for event in events
    )

    assert [
        event["data"]["message"]
        for event in events
        if event["kind"] == "deployment_import_step"
        and event["data"]["operation_id"] == job_id
    ] == ["Finding exact pinned model files", "Saving the deployment"]


@pytest.mark.asyncio
@pytest.mark.parametrize("recipient_version", ["b122", "b123", "b124"])
async def test_acquisition_rechecks_each_shard_projector_and_mtp_before_save(
    tmp_path, monkeypatch, recipient_version
):
    app = create_app(tmp_path / "state")
    store = app.state.store
    binary = tmp_path / "llama-server"
    binary.write_bytes(b"engine executable fixture")
    runtime = engine() | {"version": recipient_version}
    runtime["executable"] = str(binary)
    runtime["capabilities"]["flags"].extend(["mmproj", "spec-draft-model", "spec-type"])
    runtime["capabilities"]["sha256"] = hashlib.sha256(binary.read_bytes()).hexdigest()
    store.put("runtime", runtime)
    jobs = Jobs(SimpleNamespace(store=store))
    payload = body()
    names = [
        "model-00001-of-00002.gguf",
        "model-00002-of-00002.gguf",
        "vision/mmproj.gguf",
        "mtp/head.gguf",
    ]
    roles = (None, None, "projector", "draft-head")
    files = []
    for name, role in zip(names, roles):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        data = name.encode()
        path.write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        files.append({"name": name, "status": "downloaded", "sha256": digest})
        jobs._set_file(
            REPO,
            REV,
            name,
            status="downloaded",
            role=role,
            sha256=digest,
            local_path=str(path),
        )
    store.put("artifact", model(tmp_path / names[0], files[0]["sha256"]))
    payload["share"]["model"].update(
        sha256=files[0]["sha256"],
        projector_path=names[2],
        draft={
            "path": names[3],
            "sha256": files[3]["sha256"],
            "flag": "spec-draft-model",
        },
    )
    payload["share"]["v"] = 3
    payload["share"]["config"]["spec-type"] = "draft-mtp"
    groups = [
        {
            "id": "weights",
            "kind": "gguf_split",
            "complete": True,
            "required": names[:2],
        },
        *[
            {"id": name, "kind": "companion", "complete": True, "required": [name]}
            for name in names[2:]
        ],
    ]

    async def manifest(*args, **kwargs):
        return {"repo": REPO, "revision": REV, "groups": groups, "files": files}

    files[2]["status"] = "not_downloaded"
    jobs._set_file(REPO, REV, names[2], status="not_downloaded")
    transfers = []

    async def download_files(ident, repo, revision, selected, *, verify_local):
        transfers.append((ident, repo, revision, selected, verify_local))
        files[2]["status"] = "downloaded"
        jobs._set_file(REPO, REV, names[2], status="downloaded")

    monkeypatch.setattr(jobs, "manifest", manifest)
    monkeypatch.setattr(jobs, "download_files", download_files)
    monkeypatch.setattr(jobs, "progress", lambda *args: None)
    metadata = {
        "general.architecture": "model",
        "general.name": "Fixture model",
        "model.nextn_predict_layers": 1,
        "model.block_count": 1,
    }
    monkeypatch.setattr(sharing.adapters, "gguf_metadata", lambda path: metadata)
    monkeypatch.setattr(
        sharing.adapters,
        "option_schema",
        lambda runtime: {
            "ctx-size": {},
            "mmproj": {},
            "spec-draft-model": {},
            "spec-type": {"choices": ["draft-mtp"]},
        },
    )
    reviewed = sharing.validate(payload)
    # The review endpoint uses the exact same file plan without transferring
    # files or exposing the sender or recipient filesystem paths.
    monkeypatch.setattr(Jobs, "manifest", manifest)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as browser:
        token = (await browser.get("/api/status")).json()["csrf_token"]
        response = await browser.post(
            "/api/shared-deployments/files",
            json=payload,
            headers={"X-Menagerie-Token": token},
        )
    assert response.status_code == 200, response.text
    assert [file["name"] for file in response.json()] == names
    assert [file["role"] for file in response.json()] == [
        "weights",
        "weights",
        "projector",
        "draft-head",
    ]
    assert response.json()[2]["installed"] is False
    assert str(tmp_path) not in response.text
    assert transfers == []
    _, chosen, config = await sharing.acquire(jobs, "fixture", reviewed)
    assert chosen["version"] == recipient_version
    assert transfers == [("fixture", REPO, REV, ["weights", *names[2:]], True)]
    assert config["mmproj"] == str(tmp_path / names[2])
    assert config["spec-draft-model"] == str(tmp_path / names[3])
    metadata["general.name"] = "Wrong model"
    with pytest.raises(ValueError, match="does not match"):
        await sharing.acquire(jobs, "fixture", reviewed)
    (tmp_path / names[1]).write_bytes(b"wrong shard")
    with pytest.raises(ValueError, match="not verified"):
        await sharing.acquire(jobs, "fixture", reviewed)
    await app.state.manager.close()


def test_custom_repository_identity_only_matches_trusted_installs_not_urls():
    portable = body()
    portable["share"]["v"] = 3
    portable["share"]["runtime"] = {
        "engine": "llama.cpp",
        "repository": "example/fork",
        "version": "v1.2.0",
        "sha256": ENGINE_DIGEST,
    }
    ref = sharing.validate(portable)["runtime"]
    target = engine() | {
        "managed": None,
        "version": "v1.3.0",
        "fork_url": "https://github.com/Example/Fork.git",
    }
    assert sharing.matching_engine(ref, target, order="newer")
    assert sharing.matching_engine(ref, target | {"version": "v1.1.0"}, order="older")
    assert not sharing.matching_engine(ref, target | {"trust": False}, order="newer")
    assert not sharing.matching_engine(
        ref, target | {"fork_url": "https://github.com/Other/Fork"}, order="newer"
    )
    portable["share"]["runtime"]["repository"] = "https://github.com/example/fork"
    with pytest.raises(ValueError, match="Invalid portable engine identity"):
        sharing.validate(portable)


@pytest.mark.asyncio
@pytest.mark.parametrize("repo", [None, "example/fork"])
async def test_missing_manual_engine_never_looks_up_or_installs_an_engine(
    monkeypatch, repo
):
    payload = body()
    payload["share"].update(v=3)
    payload["share"]["runtime"] = {
        "engine": "llama.cpp",
        "sha256": ENGINE_DIGEST,
        **({"repository": repo, "recipe": "f" * 64} if repo else {}),
    }
    share = sharing.validate(payload)

    async def manifest(*args, **kwargs):
        return {"repo": REPO, "revision": REV}

    async def unexpected(*args, **kwargs):
        pytest.fail(
            "A manual engine must never reach the managed engine catalog or installer"
        )

    monkeypatch.setattr(sharing, "file_plan", lambda *args: ([], [], {}))
    monkeypatch.setattr(sharing.managed_engines, "exact_share_recipe", unexpected)
    monkeypatch.setattr(sharing.managed_engines, "install", unexpected)
    jobs = SimpleNamespace(
        store=SimpleNamespace(list=lambda kind: []),
        manager=SimpleNamespace(client=object()),
        manifest=manifest,
        import_step=lambda *args: None,
    )
    with pytest.raises(ValueError, match="Install this engine manually"):
        await sharing.acquire(jobs, "fixture", share)
