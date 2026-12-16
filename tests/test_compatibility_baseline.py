"""Frozen reference contracts, collected by the existing backend CI command."""

import copy
import json

import httpx
import pytest
from compatibility_inventory import (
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
    seed,
)

from controlplane.api import create_app
from controlplane.store import Store


@pytest.fixture
def app(tmp_path):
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
    matrix = (ROOT / "docs/maintainers/compatibility-baseline.md").read_text()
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


def test_registered_routes(app):
    expected = {
        row["surface"]
        for row in frozen()["develop"]
        if row["surface"].split(" ")[0]
        in {"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "WEBSOCKET"}
    }
    actual = {
        f"{method.upper()} {path}"
        for path, methods in app.openapi()["paths"].items()
        for method in methods
        if method in {"get", "post", "put", "delete", "patch", "options", "head"}
    }
    for route in app.routes:
        path = getattr(route, "path", None)
        if path in {"/openapi.json", "/docs", "/docs/oauth2-redirect", "/redoc"}:
            actual.update(f"{method} {path}" for method in route.methods)
        if path == "/v1/realtime":
            actual.add("WEBSOCKET /v1/realtime")
    assert_routes(actual, expected)


async def test_layout4_replay_and_managed_export(app, tmp_path):
    with app.state.store.connect() as db:
        assert db.execute("SELECT version FROM schema_version").fetchone()[0] == 4
    before = app.state.store.get("deployment", "synthetic-instance")
    unrelated = tmp_path / "unrelated-client.json"
    unrelated.write_text('{"keep": true}')
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        for path in ("/v1/models", "/models"):
            response = await client.get(path)
            assert response.status_code == 200
            assert_catalog(response.json())
        fragment = json.loads((tmp_path / "opencode-managed.json").read_text())
        assert list(fragment["providers"]["menagerie"]["models"]) == ["synthetic-model"]
        missing = await client.get("/api/templates/missing")
        assert_response(
            missing, {"status": 404, "body": {"error": "'Unknown template: missing'"}}
        )
    assert unrelated.read_text() == '{"keep": true}'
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
            test_registered_routes(app)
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
