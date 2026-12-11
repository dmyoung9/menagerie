import httpx
import pytest
from fastapi import FastAPI

from controlplane.app_update_routes import create_update_install_router

PATH = "/api/app-updates/install"
VERSION = "4.0.0"
ORIGIN = "http://127.0.0.1:8017"


class Refused(Exception):
    pass


class Stager:
    def __init__(self):
        self.calls = []
        self.state = "idle"

    async def begin(self, version, **values):
        self.calls.append((version, values))
        self.state = "downloading"

    def snapshot(self):
        return {"state": self.state}

    async def cancel(self):
        self.state = "cancelled"


@pytest.fixture
def staging():
    app = FastAPI()
    stager = Stager()
    official = {
        "status": "update_available",
        "installed": {"method": "managed-linux"},
        "checking": False,
        "latest": {"version": VERSION, "asset": {"name": "synthetic.tar.gz"}},
    }
    app.include_router(create_update_install_router(stager, lambda: official, Refused))
    return app, stager, official


async def test_local_updates_require_exact_official_offer_and_allow_cancel(staging):
    app, stager, offer = staging
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1444))
    async with httpx.AsyncClient(transport=transport, base_url=ORIGIN) as client:
        result = await client.get(PATH)
        assert result.status_code == 200
        assert result.headers["Cache-Control"] == "no-store"
        headers = {"Origin": ORIGIN}
        stage = PATH + "/start"
        assert (await client.post(stage, json={"version": VERSION})).status_code == 403
        assert (
            await client.post(stage, headers=headers, json={"version": "5.0.0"})
        ).status_code == 409
        assert (
            await client.post(
                stage,
                headers=headers,
                json={"version": VERSION, "asset_url": "https://example.test/other"},
            )
        ).status_code == 422
        offer["status"] = "check_failed"
        assert (
            await client.post(stage, headers=headers, json={"version": VERSION})
        ).status_code == 409
        offer["status"] = "update_available"
        assert not stager.calls
        staged = await client.post(stage, headers=headers, json={"version": VERSION})
        assert staged.json() == {"state": "downloading"}
        assert stager.calls == [
            (
                VERSION,
                {
                    "approved_release": VERSION,
                    "install_method": "managed-linux",
                },
            )
        ]
        cancelled = await client.post(PATH + "/cancel", headers=headers, json={})
        assert cancelled.json() == {"state": "cancelled"}


@pytest.mark.parametrize(
    ("host", "peer", "extra"),
    [
        (ORIGIN, "192.0.2.5", {}),
        ("http://192.0.2.5:8017", "127.0.0.1", {}),
        (ORIGIN, "127.0.0.1", {"Forwarded": "host=127.0.0.1"}),
        (ORIGIN, "127.0.0.1", {"Origin": "http://127.0.0.1:8018"}),
    ],
)
async def test_nonlocal_forwarded_and_cross_origin_update_is_refused(
    staging, host, peer, extra
):
    app, stager, _ = staging
    transport = httpx.ASGITransport(app=app, client=(peer, 1444))
    async with httpx.AsyncClient(transport=transport, base_url=host) as client:
        result = await client.post(
            PATH + "/start", headers={"Origin": host} | extra, json={"version": VERSION}
        )
    assert result.status_code == 403
    assert not stager.calls


@pytest.mark.parametrize(
    "opt_in,peer,headers,expected",
    [
        (True, "192.168.50.10", {}, 200),
        (False, "192.168.50.10", {}, 403),
        (True, "203.0.113.10", {}, 403),
        (True, "192.168.50.10", {"Forwarded": "proto=https"}, 403),
        (True, "192.168.50.10", {"Origin": "http://192.168.50.2:8018"}, 403),
        (True, "192.168.50.10", {"Host": "localhost:8017"}, 403),
    ],
)
async def test_only_configured_lan_can_update(staging, opt_in, peer, headers, expected):
    _, stager, official = staging
    app = FastAPI()
    origin = "http://192.168.50.2:8017"
    app.include_router(
        create_update_install_router(
            stager, lambda: official, Refused, "192.168.50.2" if opt_in else None
        )
    )
    transport = httpx.ASGITransport(app=app, client=(peer, 1444))
    async with httpx.AsyncClient(transport=transport, base_url=origin) as client:
        result = await client.post(
            PATH + "/start",
            headers={"Origin": origin} | headers,
            json={"version": VERSION},
        )
    assert result.status_code == expected
    assert bool(stager.calls) == (expected == 200)


@pytest.mark.parametrize("installed", [False, True])
async def test_windows_requires_installer_owned_handoff(staging, installed):
    from types import SimpleNamespace

    app, stager, offer = staging
    offer["installed"]["method"] = "native-windows"
    stager.handoff = SimpleNamespace(supports_update=lambda: installed)
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1444))
    async with httpx.AsyncClient(transport=transport, base_url=ORIGIN) as client:
        result = await client.post(
            PATH + "/start", headers={"Origin": ORIGIN}, json={"version": VERSION}
        )
    assert result.status_code == (200 if installed else 409)
    assert bool(stager.calls) == installed
    if installed:
        assert stager.calls[0][1]["install_method"] == "native-windows"
