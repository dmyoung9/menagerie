"""Synthetic contract guarantees, independently collected by ordinary backend CI."""

import copy
import json
import re

import pytest
from management_api_contract import (
    DOCS,
    ROOT,
    audit_failures,
    audit_walkthrough,
    check_all,
    check_links,
    deref,
    expand,
    load,
    operations,
    validate,
)


@pytest.fixture
def contract():
    return load()


def test_management_api_examples_and_cli(contract):
    check_all(*contract)


def test_management_api_all_baseline_rows_have_decisions(contract):
    spec, _ = contract
    mapping = json.loads((DOCS / "destinations.json").read_text(encoding="utf-8"))
    inventory = json.loads(
        (ROOT / "tests/fixtures/compatibility/surfaces.json").read_text(
            encoding="utf-8"
        )
    )
    families = set()
    count = 0
    for key in ("release", "develop", "additions_or_changes", "removed_or_changed"):
        for row in inventory[key]:
            decision = mapping["families"][row["family"]]
            assert decision["decision"] in {"retain", "adapt", "retain-local-format"}
            assert decision["owner"] and decision["detail"]
            assert set(decision["operations"]) <= operations(spec).keys()
            families.add(row["family"])
            count += 1
    assert count >= 1007
    assert families == mapping["families"].keys()


def test_management_api_permissions_scope_and_write_boundary(contract):
    spec, _ = contract
    permissions = spec["components"]["schemas"]["Permission"]["enum"]
    assert spec["security"] == [{"localToken": []}, {"managementBearer": []}]
    for path, method, item, operation in operations(spec).values():
        assert path.startswith("/api/v1/")
        assert "security" not in operation  # No per-operation anonymous override.
        assert operation["x-required-permissions"]
        assert set(operation["x-required-permissions"]) <= set(permissions)
        parameters = [
            deref(spec, p)
            for p in item.get("parameters", []) + operation.get("parameters", [])
        ]
        if method != "get":
            assert any(
                p["name"] == "Idempotency-Key" and p["required"] for p in parameters
            )
        if any(p["name"] == "node_id" for p in parameters):
            assert sum(p["name"] == "node_id" for p in parameters) == 1
            assert next(p for p in parameters if p["name"] == "node_id")["required"]
        if method in {"patch", "delete"} or operation["operationId"] in {
            "reviewDeployment",
            "startDeployment",
            "applyDeployment",
            "stopDeployment",
        }:
            assert any(p["name"] == "If-Match" and p["required"] for p in parameters)


def test_management_api_all_schema_references_resolve_including_sse(contract):
    spec, _ = contract
    used = set()

    def visit(value):
        if isinstance(value, dict):
            if "$ref" in value:
                ref = value["$ref"]
                if ref not in used:
                    used.add(ref)
                    visit(deref(spec, value))
            else:
                for child in value.values():
                    visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(spec["paths"])
    assert {
        ref.rsplit("/", 1)[-1]
        for ref in used
        if ref.startswith("#/components/schemas/")
    } == spec["components"]["schemas"].keys()


def test_management_api_consumer_routes_stay_separate(contract):
    spec, fixtures = contract
    assert all(path.startswith("/api/v1/") for path in spec["paths"])
    mapping = json.loads((DOCS / "destinations.json").read_text(encoding="utf-8"))
    assert mapping["families"]["gateway"]["decision"] == "retain"
    assert mapping["families"]["gateway"]["operations"] == []
    consumer = fixtures["consumers"]["chat"]
    assert consumer["path"] == "/v1/chat/completions"
    assert consumer["request"]["stream"] is True
    assert consumer["content_type"] == "text/event-stream"
    assert consumer["frames"][-1] == "[DONE]"
    assert all("error" not in frame for frame in consumer["frames"][:-1])
    policy = (DOCS / "README.md").read_text(encoding="utf-8")
    for route in ("/models", "/v1/models", "/v1/systemone", "/v1/realtime"):
        assert route in policy


@pytest.mark.parametrize(
    ("sample", "field", "value"),
    [
        ("deployment", "revision", 7),
        ("deployment", "revision", "0"),
        ("deployment", "state", "invented"),
        ("node", "private_address", "private"),
        ("engine", "executable_path", "private"),
        ("artifact", "source_credential", "private"),
        ("error", "raw_log", "private"),
        ("event", "prompt", "private"),
        ("configuration", "shell", "not allowed"),
        ("provision_approval", "plan_token", ""),
    ],
)
def test_management_api_rejects_invalid_or_disclosing_payload(
    contract, sample, field, value
):
    spec, fixtures = contract
    item = fixtures["samples"][sample]
    payload = expand(fixtures, item["value"])
    payload[field] = value
    with pytest.raises(AssertionError):
        validate(spec, payload, {"$ref": f"#/components/schemas/{item['schema']}"})


@pytest.mark.parametrize(
    "tag",
    [
        'W/"node-example/deployment-example/3"',
        "*",
        '"3"',
        '"node-example/deployment-example/3","other"',
    ],
)
def test_management_api_requires_strong_scoped_etag(contract, tag):
    spec, _ = contract
    with pytest.raises(AssertionError):
        validate(spec, tag, {"$ref": "#/components/schemas/StrongETag"})


def test_management_api_options_preserve_omission_and_sentinels(contract):
    spec, fixtures = contract
    value = expand(fixtures, fixtures["samples"]["configuration"]["value"])
    options = value["instances"][0]["options"]
    assert options == {
        "context": 0,
        "gpu_layers": "auto",
        "parallel": -1,
        "capture": False,
    }
    assert "seed" not in options
    options["context"] = None
    with pytest.raises(AssertionError):
        validate(spec, value, {"$ref": "#/components/schemas/DeploymentConfiguration"})


@pytest.mark.parametrize(
    "link",
    [
        "/api/v1/deployments/deployment-example",
        "/api/v1/deployments/deployment-example?node_id=node-other",
        "/api/v1/nodes/node-other",
        "/api/v1/nodes/node-example?node_id=node-other",
        "/api/v1/nodes/node-example/../node-other",
        "/api/v1/deployments/demo?node_id=node-example&node_id=",
        "/api/v1/nodes/node-example/%2e%2e/node-other",
        "/api/v1/nodes/node-example?node_id=node-example",
        "/api/v1/jobs/job-example?node_id=node-example#credential",
    ],
)
def test_management_api_links_cannot_escape_scope(link):
    with pytest.raises(AssertionError):
        check_links({"node_id": "node-example", "self": link})


@pytest.mark.parametrize(
    "response",
    [
        {
            "node_id": "node-other",
            "self": "/api/v1/deployments/deployment-example?node_id=node-example",
        },
        {
            "node_id": "node-other",
            "self": "/api/v1/deployments/deployment-example?node_id=node-other",
        },
        {
            "deployment_id": "deployment-other",
            "self": "/api/v1/deployments/deployment-example?node_id=node-example",
        },
        {
            "deployment_id": "deployment-other",
            "self": "/api/v1/deployments/deployment-other?node_id=node-example",
        },
    ],
)
def test_management_api_responses_must_match_request_scope(response):
    """Response node_id and resource ID must match the request target.

    Wrong-scope or wrong-resource responses should fail the oracle.
    """
    # For node_id mismatch: pass expected_node and check the response's node_id
    with pytest.raises(AssertionError):
        check_links(response, "node-example", "deployment-example", "deployment_id")


def test_management_api_response_identity_on_walkthrough(contract):
    """Mutate an expanded walkthrough response and verify the oracle catches it.

    Walkthrough samples use schema-specific IDs (deployment_id, operation_id, etc.).
    Altering one should cause check_links to raise.
    """
    spec, fixtures = contract
    fixtures = copy.deepcopy(fixtures)
    # Mutate the "created" deployment response to use a wrong deployment_id.
    row = next(r for r in fixtures["walkthrough"] if r["id"] == "created")
    row["response"] = expand(fixtures, row["response"])
    row["response"]["deployment_id"] = "wrong-deployment"
    with pytest.raises(AssertionError):
        check_all(spec, fixtures)

    # Also mutate self-link path while leaving the resource ID field valid,
    # so the self-link segment assertion gets its own regression coverage.
    spec2, fixtures2 = contract
    fixtures2 = copy.deepcopy(fixtures2)
    row = next(r for r in fixtures2["walkthrough"] if r["id"] == "created")
    row["response"] = expand(fixtures2, row["response"])
    row["response"]["self"] = (
        "/api/v1/deployments/deployment-other?node_id=node-example"
    )
    with pytest.raises(AssertionError):
        check_all(spec2, fixtures2)


@pytest.mark.parametrize(
    ("step", "field", "value"),
    [
        ("start", "scope_fingerprint", "sha256:" + "e" * 64),
        ("start", "plan_token", "unknown-review-token"),
        ("start-replay", "payload_digest", "sha256:" + "e" * 64),
    ],
)
def test_management_api_detects_changed_review_or_replay(contract, step, field, value):
    spec, fixtures = contract
    fixtures = copy.deepcopy(fixtures)
    row = next(row for row in fixtures["walkthrough"] if row["id"] == step)
    row["request"] = expand(fixtures, row["request"])
    row["request"][field] = value
    with pytest.raises((AssertionError, KeyError)):
        audit_walkthrough(spec, fixtures)


def test_management_api_detects_consumed_token_key_mismatch(contract):
    """A consumed plan token replayed under a different Idempotency-Key must fail.

    The audit tracks token → accepting key; altering the key for a replay
    step breaks the binding and should raise.
    """
    spec, fixtures = contract
    fixtures = copy.deepcopy(fixtures)
    row = next(r for r in fixtures["walkthrough"] if r["id"] == "start-replay")
    # Change the key so the accepting key differs from the original consumed key.
    # Use an unused key (16) — key 8 collides with "review-stop" and would
    # cause an unrelated collision instead of exercising the binding assertion.
    row["key"] = 16
    with pytest.raises(AssertionError, match=r"previously consumed by key"):
        audit_walkthrough(spec, fixtures)


@pytest.mark.parametrize("state", ["stopping", "failed", "succeeded"])
def test_management_api_cancelled_transfer_requires_terminal_cleanup(contract, state):
    spec, fixtures = contract
    fixtures = copy.deepcopy(fixtures)
    row = fixtures["cancellation"][2]
    row["response"] = expand(fixtures, row["response"])
    row["response"]["state"] = state
    with pytest.raises(AssertionError):
        audit_failures(spec, fixtures)


def test_management_api_detects_false_cleanup_and_late_cancel(contract):
    spec, fixtures = contract
    for index in (2, 3):
        altered = copy.deepcopy(fixtures)
        row = altered["cancellation"][index]
        row["response"] = expand(altered, row["response"])
        if index == 2:
            row["response"]["result"]["cleanup_confirmed"] = False
        else:
            row["response"]["state"] = "cancelled"
        with pytest.raises(AssertionError):
            audit_failures(spec, altered)


def test_management_api_error_codes_all_have_status_and_recovery(contract):
    spec, _ = contract
    policy = (DOCS / "README.md").read_text(encoding="utf-8")
    for code in spec["components"]["schemas"]["ErrorCode"]["enum"]:
        assert f"`{code}`" in policy
    assert re.search(r"\| 412 \| `revision_conflict`", policy)
    assert re.search(r"\| 401 \| `unauthenticated`", policy)
    assert re.search(r"\| 503 \| `unavailable`", policy)
