import os
import time

import httpx
import pytest
from dashboard_client import dashboard_token

from controlplane import storage_usage
from controlplane.api import create_app
from controlplane.store import Store


def paths(root):
    repo = "models--example--model"
    hub = root / "models" / "hf"
    lockdir = hub / ".locks" / repo
    lockdir.mkdir(parents=True)
    blobdir = hub / repo / "blobs"
    blobdir.mkdir(parents=True)
    return lockdir, blobdir


def make_partial(directory, character, *, old=True):
    path = directory / (character * 64 + ".incomplete")
    path.write_bytes(b"1234")
    if old:
        past = time.time() - 90_000
        os.utime(path, (past, past))
    return path


def test_inventory_counts_physical_files_once_and_does_not_follow_links(tmp_path):
    root = tmp_path / "state"
    _, blobdir = paths(root)
    partial = make_partial(blobdir, "a")
    complete = blobdir / "complete"
    complete.write_bytes(b"abcd")
    if os.name != "nt":
        os.link(complete, blobdir / "duplicate")
        external = tmp_path / "outside"
        external.write_bytes(b"must not count")
        (blobdir / "outside").symlink_to(external)
    usage = {r["id"]: r for r in storage_usage.overview(root)["categories"]}
    assert usage["models"]["bytes"] == complete.stat().st_size
    assert usage["partial_downloads"]["bytes"] == partial.stat().st_size
    assert storage_usage.overview(root, limit=1)["categories"][0]["complete"] is False


@pytest.mark.skipif(
    not storage_usage.partial_cleanup_supported(), reason="dir fd required"
)
def test_stale_partials_recheck_review_and_do_not_touch_complete_or_active(tmp_path):
    import fcntl

    lockdir, blobdir = paths(tmp_path)
    stale = make_partial(blobdir, "a")
    active = make_partial(blobdir, "b")
    fresh = make_partial(blobdir, "c", old=False)
    (blobdir / "complete").touch()
    (blobdir / ("d" * 64 + ".incomplete")).symlink_to(stale)
    plan, _ = storage_usage.partial_plan(tmp_path)
    assert plan["count"] == 2
    with (lockdir / ("b" * 64 + ".lock")).open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = storage_usage.clear_partials(tmp_path, plan["token"])
    assert result == {"removed": 1, "bytes": 4, "skipped": 1}
    assert not stale.exists()
    assert active.exists() and fresh.exists() and (blobdir / "complete").exists()
    assert (blobdir / ("d" * 64 + ".incomplete")).is_symlink()
    with pytest.raises(ValueError, match="Storage changed"):
        storage_usage.clear_partials(tmp_path, plan["token"])


@pytest.mark.skipif(
    not storage_usage.partial_cleanup_supported(), reason="dir fd required"
)
async def test_cleanup_endpoint_requires_token_idle_and_unreferenced_app_storage(
    tmp_path,
):
    root = tmp_path / "state"
    _, blobdir = paths(root)
    removable = make_partial(blobdir, "a")
    referenced = make_partial(blobdir, "b")
    store = Store(root)
    store.put("artifact", {"id": "registered", "local_path": str(referenced)})
    job = store.put("job", {"id": "running", "state": "RUNNING"})
    app = create_app(root)
    origin = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        plan = (await client.get("/api/storage/partial-downloads")).json()
        assert plan["count"] == 1
        url = "/api/storage/partial-downloads/clear?token=" + plan["token"]
        assert (await client.post(url, json={})).status_code == 403
        token = await dashboard_token(client)
        headers = {"Origin": origin, "X-Menagerie-Token": token}
        assert (await client.post(url, json={}, headers=headers)).status_code == 409
        assert removable.is_file()
        store.put("job", job | {"state": "SUCCEEDED"})
        res = await client.post(url, json={}, headers=headers)
        assert res.status_code == 200, res.text
        assert res.json()["removed"] == 1
        assert not removable.exists() and referenced.exists()
        assert store.get("artifact", "registered")["local_path"] == str(referenced)


@pytest.mark.skipif(
    not storage_usage.partial_reclaim_supported(), reason="protected deletion required"
)
async def test_startup_reclaims_legacy_partials_but_keeps_protected_files(tmp_path):
    import asyncio

    from filelock import FileLock

    lockdir, blobdir = paths(tmp_path)
    partial = make_partial(blobdir, "a", old=False)
    legacy = blobdir / ("b" * 64 + ".0123abcd.incomplete")
    legacy.write_bytes(b"gone")
    active = blobdir / ("c" * 64 + ".0123abcd.incomplete")
    active.write_bytes(b"still downloading")
    retained = make_partial(blobdir, "d", old=False)
    complete = blobdir / ("a" * 64)
    complete.write_bytes(b"weights")
    unknown = blobdir / ("a" * 64 + ".anything.incomplete")
    unknown.write_bytes(b"not recognized")
    app = create_app(tmp_path)
    store = app.state.store
    store.put("template", {"id": "protected", "local_path": str(retained)})

    with FileLock(lockdir / ("c" * 64 + ".lock")):
        async with app.router.lifespan_context(app):
            async with asyncio.timeout(3):
                while partial.exists() or legacy.exists():
                    await asyncio.sleep(0.01)
            assert active.read_bytes() == b"still downloading"
            assert retained.read_bytes() == b"1234"
            assert complete.read_bytes() == b"weights"
            assert unknown.read_bytes() == b"not recognized"
