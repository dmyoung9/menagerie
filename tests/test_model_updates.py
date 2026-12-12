import hashlib
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from controlplane import model_updates
from controlplane.api import create_app

OLD = "a" * 40
NEW = "b" * 40
OTHER = "f" * 64
NAMES = ["weights-00001-of-00002.gguf", "weights-00002-of-00002.gguf", "mmproj.gguf"]


def hub_file(name, digest, size=1, *, git=False):
    return SimpleNamespace(
        rfilename=name,
        size=size,
        lfs=None if git or not digest else SimpleNamespace(sha256=digest),
        blob_id=digest if git else None,
    )


@pytest.fixture
def installed(tmp_path, monkeypatch):
    app = create_app(tmp_path / "state")
    store = app.state.store
    blobs = store.root / "models" / "hf" / "models--demo--model" / "blobs"
    blobs.mkdir(parents=True)
    files = []
    siblings = {}
    names = NAMES + ["other-quant.gguf", "README.md"]
    for i, name in enumerate(names):
        content = bytes([i])
        digest = hashlib.sha256(content).hexdigest()
        path = blobs / digest
        path.write_bytes(content)
        files.append(
            {"name": name, "path": str(path), "size": len(content), "sha256": digest}
        )
        siblings[name] = hub_file(name, digest)
    latest = dict(siblings)
    calls = []

    class Hub:
        def model_info(self, repo, *, revision, files_metadata, timeout):
            assert repo == "demo/model" and files_metadata and timeout == 10
            calls.append(revision)
            return (
                SimpleNamespace(sha=OLD, siblings=list(siblings.values()))
                if revision == OLD
                else SimpleNamespace(sha=NEW, siblings=list(latest.values()))
            )

    monkeypatch.setattr(model_updates, "HfApi", Hub)
    record = {
        "id": "example",
        "name": "Fixture GGUF",
        "source": "huggingface",
        "repo": "demo/model",
        "format": "gguf",
        "upstream_ref": "main",
        "source_revision": OLD,
        "local_path": files[0]["path"],
        "sha256": files[0]["sha256"],
        "metadata": {"shards": files[:2], "projector": files[2]},
    }
    artifact = store.put("artifact", record)
    deployment = store.put(
        "deployment",
        {"id": "example-deploy", "artifact_id": "example", "name": "Fixture"},
    )
    return app, artifact, deployment, files, siblings, latest, calls


@pytest.mark.parametrize(
    "change, status, reuse, download",
    [
        ("none", "up_to_date", 3, 0),
        ("README.md", "up_to_date", 3, 0),
        ("other-quant.gguf", "up_to_date", 3, 0),
        (NAMES[1], "available", 2, 4),
        (NAMES[2], "available", 2, 4),
        ("missing", "review_required", None, None),
        ("no-fingerprint", "could_not_check", None, None),
    ],
)
async def test_installed_update_route_is_read_only(
    installed, change, status, reuse, download
):
    app, artifact, deployment, files, _, latest, calls = installed
    store = app.state.store
    if change == "missing":
        del latest[NAMES[1]]
        latest["renamed-00002-of-00002.gguf"] = hub_file(
            "renamed-00002-of-00002.gguf", OTHER, 4
        )
    elif change == "no-fingerprint":
        latest[NAMES[0]] = hub_file(NAMES[0], None)
    elif change != "none":
        latest[change] = hub_file(change, OTHER, 4)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.get("/api/models/example/upstream-update")
    assert response.status_code == 200
    result = response.json()
    assert result["status"] == status
    assert result["installed_revision"] == OLD
    assert result["upstream_revision"] == NEW
    assert result["reuse_bytes"] == reuse
    assert result["download_bytes"] == download
    assert {f["name"] for f in result["files"]} == set(NAMES)
    if status == "available":
        assert [f["name"] for f in result["files"] if f["status"] == "changed"] == [
            change
        ]
    assert store.get("artifact", "example") == artifact
    assert store.get("deployment", "example-deploy") == deployment
    assert store.list("job") == []
    for i, f in enumerate(files):
        assert Path(f["path"]).read_bytes() == bytes([i])
    assert calls == [OLD, "main"]


def test_pinned_has_no_network_until_one_off_comparison(installed):
    _, artifact, _, _, _, _, calls = installed
    artifact.pop("upstream_ref")
    result = model_updates.check(artifact, [])
    assert result["status"] == "pinned" and not calls
    assert (
        model_updates.check(artifact, [], compare_main=True)["status"] == "up_to_date"
    )
    assert calls == [OLD, "main"]
    assert "upstream_ref" not in artifact


def test_legacy_gguf_recovers_only_unique_pinned_path(installed):
    _, artifact, _, files, pinned, latest, _ = installed
    artifact["metadata"] = {}
    old_shard = pinned.pop(NAMES[0])
    name = "q4/weights.gguf"
    pinned[name] = hub_file(name, old_shard.lfs.sha256)
    latest[name] = hub_file(name, OTHER, 4)
    result = model_updates.check(artifact, [])
    assert result["status"] == "available"
    assert [f["name"] for f in result["files"]] == [name]
    pinned["duplicate.gguf"] = hub_file("duplicate.gguf", files[0]["sha256"])
    assert model_updates.check(artifact, [])["status"] == "could_not_check"


def test_safetensors_git_metadata_requires_comparable_identity(installed):
    _, artifact, _, files, pinned, latest, _ = installed
    pinned["model.safetensors"] = hub_file("model.safetensors", files[0]["sha256"])
    latest["model.safetensors"] = pinned["model.safetensors"]
    pinned["config.json"] = hub_file("config.json", "c" * 40, git=True)
    latest["config.json"] = hub_file("config.json", "d" * 40, git=True)
    artifact["format"] = "safetensors"
    artifact["metadata"] = {
        "file_sha256": {
            "model.safetensors": files[0]["sha256"],
            "config.json": files[1]["sha256"],
            "README.md": files[4]["sha256"],
        }
    }
    result = model_updates.check(artifact, [])
    assert result["status"] == "available"
    assert [f["name"] for f in result["files"] if f["status"] == "changed"] == [
        "config.json"
    ]
    assert result["reuse_bytes"] is None  # local snapshot is absent


def test_only_companions_used_by_this_deployment_are_compared(installed):
    _, artifact, _, files, _, latest, _ = installed
    artifact["metadata"].pop("projector")
    acquired = [
        {
            "name": f["name"],
            "repo": artifact["repo"],
            "source_revision": OLD,
            "role": "projector",
            "status": "downloaded",
            "sha256": f["sha256"],
            "local_path": f["path"],
        }
        for f in files[2:4]
    ]
    deployments = [
        {"artifact_id": artifact["id"], "config": {"mmproj": files[2]["path"]}},
        {"artifact_id": "other", "config": {"mmproj": files[3]["path"]}},
    ]
    latest[NAMES[2]] = hub_file(NAMES[2], OTHER, 4)
    latest[files[3]["name"]] = hub_file(files[3]["name"], OTHER, 4)
    result = model_updates.check(artifact, acquired, deployments=deployments)
    assert result["status"] == "available"
    assert [f["name"] for f in result["files"] if f["status"] == "changed"] == [
        NAMES[2]
    ]


def test_snapshot_never_guesses_between_cached_variants(installed):
    _, artifact, _, files, pinned, latest, _ = installed
    artifact["format"] = "safetensors"
    artifact["metadata"] = {
        "file_sha256": {
            "model.safetensors": files[0]["sha256"],
            "other-quant.safetensors": files[1]["sha256"],
        }
    }
    pinned["model.safetensors"] = hub_file("model.safetensors", files[0]["sha256"])
    pinned["other-quant.safetensors"] = hub_file(
        "other-quant.safetensors", files[1]["sha256"]
    )
    latest["model.safetensors"] = pinned["model.safetensors"]
    latest["other-quant.safetensors"] = hub_file("other-quant.safetensors", OTHER, 4)
    assert model_updates.check(artifact, [])["status"] == "could_not_check"
    artifact["metadata"]["repository_files"] = ["model.safetensors"]
    assert model_updates.check(artifact, [])["status"] == "up_to_date"
