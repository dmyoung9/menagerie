import asyncio
import json

import httpx
import pytest

from controlplane import app_updates
from controlplane.api import create_app

LINUX = {
    "version": "3.5.0-beta2",
    "method": "managed-linux",
    "platform": "linux-x86_64",
}
WINDOWS = {"version": "3.4.0", "method": "native-windows", "platform": "windows-x86_64"}


def raw_release(version, assets=None, **edits):
    names = assets if assets is not None else [f"menagerie-{version}-linux.tar.gz"]
    return {
        "tag_name": f"v{version}",
        "prerelease": "-beta" in version,
        "draft": False,
        "published_at": "2026-01-01T12:00:00Z",
        "body": "Untrusted Markdown is intentionally not part of the cache.",
        "assets": [
            {
                "name": name,
                "size": 64_000,
                "browser_download_url": (
                    f"{app_updates.GITHUB}/releases/download/v{version}/{name}"
                ),
                "digest": "sha256:" + "a" * 64,
                "state": "uploaded",
            }
            for name in names
        ],
    } | edits


@pytest.mark.parametrize(
    "tags",
    [("3.5.0-beta2", "3.5.0-beta12", "3.5.0", "3.10.0"), ("3.5.0b1", "3.5.0b2")],
)
def test_release_order_is_numeric(tags):
    assert sorted(reversed(tags), key=app_updates.version_key) == list(tags)


def test_only_published_releases_and_exact_official_assets_are_used():
    bad = raw_release("9.0.0")
    bad["assets"][0]["browser_download_url"] = "https://example.test/bundle"
    raw = [
        raw_release("3.5.0-beta2"),
        raw_release("3.5.0-beta12"),
        raw_release("3.5.0", draft=True),
        raw_release("3.6.0", published_at=None),
        raw_release("3.7.0", prerelease=True),
        raw_release("3.0.0"),
        bad,
    ]
    result = app_updates.normalize_releases(raw)
    assert [item["version"] for item in result] == [
        "9.0.0",
        "3.5.0-beta12",
        "3.5.0-beta2",
        "3.0.0",
    ]
    assert result[0]["assets"] == {}
    assert "body" not in result[0]


def test_install_identity_requires_owned_current_linux_release(tmp_path, monkeypatch):
    prefix = tmp_path / "app" / "releases" / ("a" * 64)
    prefix.mkdir(parents=True)
    package = prefix / "lib" / "app_updates.py"
    package.parent.mkdir()
    package.touch()
    monkeypatch.setattr(app_updates.sys, "prefix", str(prefix))
    monkeypatch.setattr(app_updates, "__file__", str(package))
    monkeypatch.setattr(app_updates.platform, "system", lambda: "Linux")
    monkeypatch.setattr(app_updates.platform, "machine", lambda: "AMD64")
    assert app_updates.install_identity()["method"] == "unmanaged"
    application = prefix.parent.parent
    (application / ".menagerie-installer").touch()
    (prefix / ".complete").touch()
    (application / "current").symlink_to(prefix, target_is_directory=True)
    assert app_updates.install_identity()["method"] == "managed-linux"
    monkeypatch.setattr(app_updates, "__file__", str(tmp_path / "app_updates.py"))
    assert app_updates.install_identity()["method"] == "unmanaged"


@pytest.mark.parametrize(
    ("identity", "expected", "asset"),
    [
        (WINDOWS, "update_available", "menagerie-3.5.0-windows-x64-setup.exe"),
        (WINDOWS | {"platform": "windows-aarch64"}, "unsupported", None),
        (
            WINDOWS | {"version": "3.5.0"},
            "up_to_date",
            "menagerie-3.5.0-windows-x64-setup.exe",
        ),
        (
            WINDOWS | {"version": "3.6.0"},
            "up_to_date",
            "menagerie-3.5.0-windows-x64-setup.exe",
        ),
        (WINDOWS | {"method": "unmanaged"}, "unsupported", None),
        (LINUX | {"method": "container"}, "update_available", "container-image.txt"),
    ],
)
def test_compatibility_and_channel_are_explicit(tmp_path, identity, expected, asset):
    raw = [
        raw_release(
            "3.5.0",
            [
                "menagerie-3.5.0-windows-x64-setup.exe",
                "container-image.txt",
            ],
        ),
        raw_release("3.6.0-beta1"),
    ]
    updates = app_updates.AppUpdates(tmp_path, identity=identity)
    assert updates.snapshot()["status"] == "not_checked"
    updates.releases = app_updates.normalize_releases(raw)
    updates.last_success_at = 100
    result = updates.snapshot(local=True)
    assert result["status"] == expected
    actual = result["latest"]["asset"]
    assert (actual["name"] if actual else None) == asset
    if identity["method"] == "container":
        assert result["installed"]["scope"] == "server"
        assert result["latest"]["image_ref"] == "ghcr.io/dmyoung9/menagerie:3.5.0"
    else:
        assert result["installed"]["scope"] == "local"
    assert updates.snapshot(local=False)["installed"]["scope"] == "server"


async def test_coalesces_checks_and_keeps_cached_result_on_error(tmp_path):
    entrance, release = asyncio.Event(), asyncio.Event()
    calls = 0
    now = 10_000
    available = [
        raw_release("3.5.0-beta12"),
        raw_release("3.5.0-beta2"),
        raw_release("3.0.0"),
    ]

    async def fixture():
        nonlocal calls
        calls += 1
        entrance.set()
        await release.wait()
        if calls == 1:
            return app_updates.normalize_releases(available)
        raise app_updates.UpstreamError(
            "The release service is temporarily limiting checks.", now + 1000
        )

    updates = app_updates.AppUpdates(
        tmp_path, identity=LINUX, fetch=fixture, clock=lambda: now
    )
    updates.request_check()
    updates.request_check(automatic=True)
    await asyncio.wait_for(entrance.wait(), timeout=1)
    updates.request_check()
    assert calls == 1
    assert updates.snapshot()["checking"]
    release.set()
    await updates.task
    assert updates.snapshot()["status"] == "up_to_date"
    await updates.set_preferences(
        app_updates.UpdatePreferences(channel="preview", background=False)
    )
    assert updates.snapshot()["latest"]["version"] == "3.5.0-beta12"
    assert updates.snapshot()["status"] == "update_available"
    now += 100
    updates.request_check()
    await updates.task
    stale = updates.snapshot()
    assert stale["status"] == "check_failed"
    assert stale["latest"]["version"] == "3.5.0-beta12"
    assert stale["last_success_at"] == now - 100
    assert stale["retry_at"] == now + 1000
    updates.request_check()
    assert calls == 2

    reloaded = app_updates.AppUpdates(
        tmp_path, identity=LINUX, fetch=fixture, clock=lambda: now
    )
    persisted = reloaded.snapshot()
    assert persisted["latest"] == stale["latest"]
    assert persisted["last_success_at"] == stale["last_success_at"]
    assert persisted["retry_at"] == stale["retry_at"]
    assert persisted["channel"] == "preview"
    reloaded.request_check()
    assert reloaded.task is None  # An explicit GitHub rate limit still applies.
    assert "Untrusted Markdown" not in (tmp_path / "app-updates.json").read_text()


async def test_manual_retry_does_not_wait_for_automatic_backoff(tmp_path):
    now = 10_000
    calls = 0

    async def fetch():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OSError("temporarily offline")
        return app_updates.normalize_releases([raw_release("3.5.0")])

    updates = app_updates.AppUpdates(
        tmp_path, identity=LINUX, fetch=fetch, clock=lambda: now
    )
    updates.request_check()
    await updates.task
    assert updates.snapshot()["status"] == "check_failed"
    assert updates.snapshot()["retry_at"] == now + 60

    # The backoff survives a restart, but only limits automatic checks.
    updates = app_updates.AppUpdates(
        tmp_path, identity=LINUX, fetch=fetch, clock=lambda: now
    )
    updates.request_check(automatic=True)
    assert updates.task is None
    updates.request_check()
    await updates.task
    assert calls == 2
    assert updates.snapshot()["status"] == "update_available"
    assert updates.snapshot()["retry_at"] is None


async def test_auto_check_defaults_on_and_refreshes_only_when_due(tmp_path):
    now = 10_000
    calls = 0

    async def fetch():
        nonlocal calls
        calls += 1
        return app_updates.normalize_releases([raw_release("3.5.0")])

    updates = app_updates.AppUpdates(
        tmp_path, identity=LINUX, fetch=fetch, clock=lambda: now
    )
    assert updates.snapshot()["channel"] == "stable"
    assert updates.snapshot()["background"] is True
    updates.start()
    await asyncio.sleep(0)
    assert updates.task is not None
    await updates.task
    assert calls == 1
    now += app_updates.INTERVAL - 1
    updates.request_check(automatic=True)
    assert calls == 1
    now += 1
    updates.request_check(automatic=True)
    await updates.task
    assert calls == 2
    await updates.close()


async def test_auto_check_opt_out_is_preserved_on_restart(tmp_path):
    async def fetch():
        return app_updates.normalize_releases([raw_release("3.5.0")])

    updates = app_updates.AppUpdates(tmp_path, identity=LINUX, fetch=fetch)
    await updates.set_preferences(
        app_updates.UpdatePreferences(channel="stable", background=False)
    )
    reloaded = app_updates.AppUpdates(tmp_path, identity=LINUX, fetch=fetch)
    assert reloaded.snapshot()["background"] is False
    reloaded.start()
    await asyncio.sleep(0)
    assert reloaded.task is None
    assert reloaded.snapshot()["status"] == "not_checked"
    await reloaded.close()


async def test_api_checks_origin_scope_and_nonblocking_reads(tmp_path):
    app = create_app(tmp_path)
    entered, done = asyncio.Event(), asyncio.Event()

    async def release_check():
        entered.set()
        await done.wait()
        return app_updates.normalize_releases([raw_release("3.5.0")])

    app.state.app_updates.fetch = release_check
    app.state.app_updates.identity = LINUX
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
    ) as client:
        state = (await client.get("/api/status")).json()
        assert state["app_update"] == "not_checked"
        assert state["app_update_release"] is None
        assert (await client.get("/api/app-updates")).json()["installed"][
            "scope"
        ] == "local"
        assert (
            await client.get(
                "/api/app-updates", headers={"X-Forwarded-For": "127.0.0.1"}
            )
        ).json()["installed"]["scope"] == "server"
        assert (await client.post("/api/app-updates/check", json={})).status_code == 403
        headers = {
            "X-Menagerie-Token": state["csrf_token"],
            "Origin": "http://127.0.0.1",
        }
        try:
            checking = await asyncio.wait_for(
                client.post("/api/app-updates/check", json={}, headers=headers), 1
            )
            assert checking.status_code == 200
            assert checking.json()["checking"]
            await asyncio.wait_for(entered.wait(), 1)
            assert (
                await asyncio.wait_for(client.get("/api/status"), 1)
            ).status_code == 200
        finally:
            done.set()
            await app.state.app_updates.close()
        assert (await client.get("/api/app-updates")).json()[
            "status"
        ] == "update_available"
        assert (await client.get("/api/status")).json()["app_update_release"] == {
            "version": "3.5.0",
            "prerelease": False,
        }
        assert (
            await client.post(
                "/api/app-updates/preferences",
                json={"channel": "nightly", "background": False},
                headers=headers,
            )
        ).status_code == 422
        assert app.state.store.list("job") == []
    await app.state.manager.close()


async def test_fetch_checks_only_official_public_metadata_without_credentials(
    monkeypatch,
):
    args = []
    original = httpx.AsyncClient

    async def handler(request):
        assert request.method == "GET"
        assert str(request.url) == app_updates.RELEASES_API
        assert request.headers.get("authorization") is None
        return httpx.Response(200, content=json.dumps([raw_release("3.5.0")]).encode())

    def fake_client(**options):
        args.append(options)
        return original(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(app_updates.httpx, "AsyncClient", fake_client)
    result = await app_updates.fetch_releases()
    assert result[0]["version"] == "3.5.0"
    assert args[0]["trust_env"] is False
    assert args[0]["follow_redirects"] is False


async def test_fetch_rejects_oversized_metadata(monkeypatch):
    original = httpx.AsyncClient

    def fake_client(**_options):
        return original(
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    200, content=b" " * (app_updates.MAX_DOCUMENT + 1)
                )
            )
        )

    monkeypatch.setattr(app_updates.httpx, "AsyncClient", fake_client)
    with pytest.raises(ValueError, match="size limit"):
        await app_updates.fetch_releases()
