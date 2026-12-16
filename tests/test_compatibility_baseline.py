"""Frozen reference contracts, collected by the existing backend CI command."""

import copy
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import compatibility_inventory
import httpx
import pytest
from compatibility_inventory import (
    FIXTURES,
    REFERENCE,
    RELEASE,
    ROOT,
    frozen,
    inventory,
    source_files,
)
from compatibility_replay import (
    assert_catalog,
    assert_response,
    assert_routes,
    normalize,
    registered_routes,
    seed,
)

from controlplane import api, jobs
from controlplane.api import create_app
from controlplane.store import Store


@pytest.fixture
def app(tmp_path, monkeypatch):
    # Both asset branches use owned fixtures, never an existing dashboard build.
    monkeypatch.setattr(api, "__file__", str(tmp_path / "api.py"))
    monkeypatch.setattr(api, "ROOT", tmp_path / "checkout")
    application = create_app(tmp_path)
    seed(application.state.store, tmp_path)
    return application


def test_surface_inventory():
    assert inventory(source_files()) == frozen()["develop"]


def test_frozen_provenance_and_delta():
    snapshot = frozen()
    assert snapshot["release_sha"] == RELEASE
    assert snapshot["develop_sha"] == REFERENCE
    assert snapshot["additions_or_changes"] == [
        row for row in snapshot["develop"] if row not in snapshot["release"]
    ]
    assert snapshot["removed_or_changed"] == [
        row for row in snapshot["release"] if row not in snapshot["develop"]
    ]


def test_every_surface_has_a_delivery_mapping():
    matrix = (ROOT / "docs/maintainers/compatibility-baseline.md").read_text(
        encoding="utf-8"
    )
    families = {row["family"] for row in frozen()["develop"]}
    for family in families:
        line = next(
            line for line in matrix.splitlines() if line.startswith(f"| {family} |")
        )
        columns = [column.strip() for column in line.strip("|").split("|")]
        assert len(columns) == 7
        assert all(columns)
        assert "#" in columns[5]
        assert columns[6] in {"P", "D", "S"}


def assert_reference_registrations(app, assets=False):
    expected = {
        row["surface"]
        for row in frozen()["develop"]
        if row["surface"].split(" ")[0]
        in {
            "GET",
            "POST",
            "PUT",
            "DELETE",
            "PATCH",
            "HEAD",
            "OPTIONS",
            "WEBSOCKET",
            "MOUNT",
        }
        and row.get("availability")
        not in ({"no-dashboard-assets"} if assets else {"dashboard-assets"})
    }
    assert_routes(registered_routes(app.routes), expected)


def test_registered_routes(app):
    assert_reference_registrations(app)


def test_registered_routes_with_assets(app, tmp_path):
    (tmp_path / "static/assets").mkdir(parents=True)
    with_assets = create_app(tmp_path / "asset-state")
    assert_reference_registrations(with_assets, assets=True)
    with_assets.router.routes[:] = [
        route
        for route in with_assets.routes
        if getattr(route, "path", None) != "/favicon.svg"
    ]
    with pytest.raises(AssertionError):
        assert_reference_registrations(with_assets, assets=True)


def test_registration_oracle_includes_hidden_nested_and_websocket_routes(app):
    from fastapi import APIRouter

    before = registered_routes(app.routes)
    outer = APIRouter(prefix="/outer")
    inner = APIRouter(prefix="/inner")

    async def unused():
        raise AssertionError("Registration inspection must not execute handlers")

    inner.add_api_route(
        "/hidden", unused, methods=["GET", "POST"], include_in_schema=False
    )
    inner.add_api_websocket_route("/socket", unused)
    outer.include_router(inner)
    app.include_router(outer, prefix="/mounted")
    assert "/mounted/outer/inner/hidden" not in app.openapi()["paths"]
    expected = before | {
        "GET /mounted/outer/inner/hidden",
        "POST /mounted/outer/inner/hidden",
        "WEBSOCKET /mounted/outer/inner/socket",
    }
    assert_routes(registered_routes(app.routes), expected)
    with pytest.raises(AssertionError):
        assert_routes(registered_routes(app.routes), before)
    inner.routes[:] = [
        route for route in inner.routes if not route.path.endswith("/socket")
    ]
    # Older FastAPI copies routes at inclusion; exercise removal on a standalone
    # nested router too, rather than depending on that implementation detail.
    assert "WEBSOCKET /inner/socket" not in registered_routes(inner.routes)
    with pytest.raises(AssertionError):
        assert_routes(
            registered_routes(inner.routes),
            {"GET /inner/hidden", "POST /inner/hidden", "WEBSOCKET /inner/socket"},
        )


def test_environment_and_update_inventory():
    rows = inventory(source_files())
    for source, names in {
        "controlplane/adapters.py": {
            "LANG",
            "WINDIR",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "APPDATA",
            "PATHEXT",
            "PATH",
            "HOME",
            "LOCALAPPDATA",
            "CUDA_VISIBLE_DEVICES",
        },
        "controlplane/app_update_install.py": {
            "HOME",
            "PATH",
            "LANG",
            "LC_ALL",
            "XDG_DATA_HOME",
            "XDG_CACHE_HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "TEMP",
            "TMP",
            "SystemRoot",
            "GH_CONFIG_DIR",
            "GH_PROMPT_DISABLED",
            "GH_NO_UPDATE_NOTIFIER",
        },
        "controlplane/runtime_pool.py": {"LLAMA_CACHE"},
    }.items():
        assert {f"env {name}" for name in names} <= {
            row["surface"] for row in rows if row["source"] == source
        }
    for source, field in (
        ("controlplane/app_update_routes.py", "UpdateRequest.version"),
        ("controlplane/app_updates.py", "UpdatePreferences.channel"),
        ("controlplane/app_updates.py", "UpdatePreferences.background"),
    ):
        assert any(row["surface"] == f"config {field}" for row in rows)
        assert any(row["surface"] == f"contract source {source}" for row in rows)


@pytest.mark.parametrize(
    "listener,peer,origin,reason",
    [
        (
            "127.0.0.1",
            "127.0.0.1",
            "https://foreign.invalid",
            "Same-origin connection required",
        ),
        ("203.0.113.10", "127.0.0.1", "http://127.0.0.1", "Loopback inference only"),
        ("127.0.0.1", "203.0.113.11", "http://127.0.0.1", "Loopback inference only"),
    ],
)
async def test_realtime_denial_without_accept(app, listener, peer, origin, reason):
    messages = []

    async def receive():
        raise AssertionError("Denied WebSocket must not receive application data")

    async def send(message):
        messages.append(message)

    await app(
        {
            "type": "websocket",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "scheme": "ws",
            "path": "/v1/realtime",
            "raw_path": b"/v1/realtime",
            "root_path": "",
            "query_string": b"model=synthetic-model",
            "headers": [(b"host", b"127.0.0.1"), (b"origin", origin.encode())],
            "server": (listener, 80),
            "client": (peer, 12345),
            "subprotocols": [],
        },
        receive,
        send,
    )
    assert messages == [{"type": "websocket.close", "code": 1008, "reason": reason}]


async def test_mocked_upstream_discovery_replay(app, monkeypatch):
    fixture = json.loads(
        (FIXTURES / "upstream-search.json").read_text(encoding="utf-8")
    )
    calls = []

    class SyntheticHub:
        def list_models(self, **kwargs):
            calls.append(kwargs)
            return [SimpleNamespace(**row) for row in fixture["upstream"]]

    monkeypatch.setattr(jobs, "HfApi", SyntheticHub)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.get("/api/catalog/hf", params=fixture["request"])
    assert_response(response, fixture["response"])
    assert calls == [fixture["upstream_arguments"]]
    assert app.state.store.list("job") == []


def test_inventory_decoding_with_cp1252_defaults(tmp_path, monkeypatch):
    source = 'message = "café — ·"\n'
    files = {
        "controlplane/api.py": source,
        "install.sh": "#!/bin/bash\n# café — ·\nwhile (($#)); do\nshift\ndone\n",
    }
    for name, text in files.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))

    original_read = Path.read_text

    def cp1252_read(path, encoding=None, **kwargs):
        return original_read(path, encoding=encoding or "cp1252", **kwargs)

    def git_output(argv, *, cwd, text, encoding=None):
        assert cwd == tmp_path and text is True
        payload = (
            "\n".join(files)
            if argv[1] == "ls-tree"
            else files[argv[-1].split(":", 1)[1]]
        )
        return payload.encode("utf-8").decode(encoding or "cp1252")

    monkeypatch.setattr(compatibility_inventory, "ROOT", tmp_path)
    monkeypatch.setattr(Path, "read_text", cp1252_read)
    monkeypatch.setattr(compatibility_inventory.subprocess, "check_output", git_output)
    checkout = source_files()
    reference = source_files("synthetic-ref")
    assert checkout == reference == files
    row = next(
        row
        for row in inventory(reference)
        if row["surface"] == "contract source controlplane/api.py"
    )
    assert (
        row["schema"] == "sha256:" + hashlib.sha256(source.encode("utf-8")).hexdigest()
    )


async def test_layout4_replay_and_managed_export(app, tmp_path):
    with app.state.store.connect() as db:
        assert db.execute("SELECT version FROM schema_version").fetchone()[0] == 4
    before = app.state.store.get("deployment", "synthetic-instance")
    unrelated = tmp_path / "unrelated-client.json"
    unrelated.write_text('{"keep": true}', encoding="utf-8")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        for path in ("/v1/models", "/models"):
            response = await client.get(path)
            assert response.status_code == 200
            assert_catalog(response.json())
        fragment = json.loads(
            (tmp_path / "opencode-managed.json").read_text(encoding="utf-8")
        )
        assert list(fragment["providers"]["menagerie"]["models"]) == ["synthetic-model"]
        missing = await client.get("/api/templates/missing")
        assert_response(
            missing, {"status": 404, "body": {"error": "'Unknown template: missing'"}}
        )
    assert unrelated.read_text(encoding="utf-8") == '{"keep": true}'
    restored = Store(tmp_path).get("deployment", "synthetic-instance")
    assert restored == before
    assert restored["config"] == {"ctx-size": 0, "parallel": -1}
    assert "gpu" not in restored
    assert app.state.store.get("deployment_set", "synthetic-pool")["gpu"] is None
    assert app.state.store.list("job") == []


FAMILIES = sorted(
    {
        row["family"]
        for row in frozen()["develop"]
        if row["surface"].startswith(("GET ", "POST ", "PUT ", "WEBSOCKET "))
    }
)


@pytest.mark.parametrize("family", FAMILIES)
async def test_each_api_family_denies_foreign_origin_without_disclosure(app, family):
    row = next(
        row
        for row in frozen()["develop"]
        if row["family"] == family
        and row["surface"].startswith(("GET ", "POST ", "PUT "))
    )
    method, path = row["surface"].split(" ", 1)
    path = path.replace("{ident}", "missing").replace("{kind}", "models")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.request(
            method,
            path,
            headers={"Origin": "https://foreign.invalid"},
        )
    assert_response(
        response, {"status": 403, "body": {"error": "Same-origin requests required"}}
    )
    assert "synthetic" not in response.text
    assert str(app.state.store.root) not in response.text


def test_normalization_preserves_semantics():
    original = {
        "id": "stable-model",
        "revision": 7,
        "ts": 123.5,
        "optional": None,
        "items": [{"id": "b"}, {"id": "a"}],
    }
    result = normalize(original, {("ts",): (123.5, "<clock>")})
    assert result == original | {"ts": "<clock>"}
    assert "omitted" not in result
    assert result["optional"] is None
    with pytest.raises(ValueError, match="Only clock"):
        normalize(original, {("revision",): (7, "<clock>")})
    with pytest.raises(ValueError, match="Only clock"):
        normalize(original, {("id",): ("stable-model", "<id>")})
    with pytest.raises(ValueError, match="Unexpected"):
        normalize(original, {("ts",): (123, "<clock>")})


@pytest.mark.parametrize(
    "regression", ["missing-route", "disclosure", "model-id", "error"]
)
async def test_oracle_rejects_required_regressions(app, regression):
    """Mutation probes prove that the same replay assertions fail closed."""
    if regression == "missing-route":
        app.router.routes[:] = [
            route
            for route in app.router.routes
            if getattr(route, "path", None) != "/v1/models"
        ]
        app.openapi_schema = None
        with pytest.raises(AssertionError):
            assert_reference_registrations(app)
        return
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        if regression == "error":
            expected = {
                "status": 403,
                "body": {"error": "Same-origin requests required"},
            }
            with pytest.raises(AssertionError):
                assert_response(
                    httpx.Response(
                        403, json={"detail": "Same-origin requests required"}
                    ),
                    expected,
                )
        else:
            body = copy.deepcopy((await client.get("/v1/models")).json())
            if regression == "model-id":
                body["data"][0]["id"] = "changed-model"
            else:
                body["data"][0]["private_path"] = "/synthetic/private"
            with pytest.raises(AssertionError):
                assert_catalog(body)
