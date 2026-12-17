"""Offline contract checks. This is an exchange oracle, not an HTTP implementation."""

import argparse
import copy
import hashlib
import json
import re
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import yaml
from fastapi.openapi.models import OpenAPI

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs/architecture/management-api"
FIXTURES = ROOT / "tests/fixtures/management_api"
METHODS = {"get", "post", "patch", "put", "delete"}
NOW_MS = 1893456000000


def load():
    return (
        yaml.safe_load((DOCS / "openapi.yaml").read_text(encoding="utf-8")),
        json.loads((FIXTURES / "exchanges.json").read_text(encoding="utf-8")),
    )


def deref(spec, value):
    while "$ref" in value:
        assert set(value) == {"$ref"}, (
            "Reference siblings need explicit validator support"
        )
        assert value["$ref"].startswith("#/")
        target = spec
        for part in value["$ref"][2:].split("/"):
            target = target[part.replace("~1", "/").replace("~0", "~")]
        value = target
    return value


def expand(fixtures, value, stack=()):
    if isinstance(value, list):
        return [expand(fixtures, item, stack) for item in value]
    if not isinstance(value, dict):
        return value
    if "$sample" in value:
        name = value["$sample"]
        assert name not in stack, "Cyclic example"
        assert set(value) <= {"$sample", "with"}
        result = expand(fixtures, fixtures["samples"][name]["value"], (*stack, name))
        if "with" in value:
            result.update(expand(fixtures, value["with"], stack))
        return result
    return {key: expand(fixtures, item, stack) for key, item in value.items()}


def validate(spec, value, schema, full=False):
    """Check the contract's closed schema vocabulary; fail if it grows unchecked."""
    if full:
        from jsonschema import Draft202012Validator, FormatChecker

        Draft202012Validator(
            {"allOf": [schema], "components": spec["components"]},
            format_checker=FormatChecker(),
        ).validate(value)
        return
    schema = deref(spec, schema)
    assert set(schema) <= {
        "type",
        "description",
        "pattern",
        "format",
        "enum",
        "const",
        "minLength",
        "maxLength",
        "minimum",
        "maximum",
        "properties",
        "required",
        "additionalProperties",
        "maxProperties",
        "minItems",
        "maxItems",
        "uniqueItems",
        "items",
        "oneOf",
        "default",
        "title",
    }, f"Unsupported schema vocabulary: {set(schema)}"
    if "oneOf" in schema:
        matches = 0
        for choice in schema["oneOf"]:
            try:
                validate(spec, value, choice)
                matches += 1
            except AssertionError:
                pass
        assert matches == 1, f"oneOf matched {matches} branches"
        return
    types = schema.get("type", [])
    types = [types] if isinstance(types, str) else types
    predicates = {
        "null": lambda v: v is None,
        "string": lambda v: isinstance(v, str),
        "integer": lambda v: type(v) is int,
        "number": lambda v: type(v) in (int, float),
        "boolean": lambda v: type(v) is bool,
        "array": lambda v: isinstance(v, list),
        "object": lambda v: isinstance(v, dict),
    }
    assert not types or any(predicates[t](value) for t in types), (value, types)
    if "enum" in schema:
        assert value in schema["enum"]
    if "const" in schema:
        assert value == schema["const"]
    if isinstance(value, str):
        assert len(value) >= schema.get("minLength", 0)
        assert len(value) <= schema.get("maxLength", float("inf"))
        if "pattern" in schema:
            assert re.search(schema["pattern"], value), (value, schema["pattern"])
        if schema.get("format") == "date-time":
            try:
                assert datetime.fromisoformat(value.replace("Z", "+00:00")).tzinfo
            except ValueError as exc:
                raise AssertionError("Invalid timestamp") from exc
    if type(value) in (int, float):
        assert schema.get("minimum", -float("inf")) <= value
        assert value <= schema.get("maximum", float("inf"))
    if isinstance(value, list):
        assert schema.get("minItems", 0) <= len(value)
        assert len(value) <= schema.get("maxItems", float("inf"))
        if schema.get("uniqueItems"):
            assert len({json.dumps(v, sort_keys=True) for v in value}) == len(value)
        for item in value:
            validate(spec, item, schema["items"])
    if isinstance(value, dict):
        assert set(schema.get("required", [])) <= value.keys()
        assert len(value) <= schema.get("maxProperties", float("inf"))
        properties = schema.get("properties", {})
        for key, item in value.items():
            if key in properties:
                validate(spec, item, properties[key])
            else:
                extra = schema.get("additionalProperties", True)
                assert extra is not False, f"Unspecified field: {key}"
                if isinstance(extra, dict):
                    validate(spec, item, extra)


def operations(spec):
    return {
        operation["operationId"]: (path, method, path_item, operation)
        for path, path_item in spec["paths"].items()
        for method, operation in path_item.items()
        if method in METHODS
    }


def key_for(exchange):
    return (
        f"m1.{exchange.get('key_time_ms', NOW_MS)}."
        f"00000000-0000-4000-8000-{exchange['key']:012x}"
    )


def headers_for(exchange):
    headers = dict(exchange.get("headers", {}))
    if "key" in exchange:
        headers["Idempotency-Key"] = key_for(exchange)
        body = json.dumps(exchange.get("request"), separators=(",", ":")).encode()
        headers["Content-Length"] = len(body) if "request" in exchange else 0
        if "request" in exchange:
            headers["Content-Type"] = "application/json"
    return headers


def check_links(value, node=None):
    if isinstance(value, dict):
        node = value.get("node_id", node)
        for item in value.values():
            check_links(item, node)
    elif isinstance(value, list):
        for item in value:
            check_links(item, node)
    elif isinstance(value, str) and value.startswith("/api/v1/"):
        parts = urlsplit(value)
        assert not parts.netloc and not parts.fragment
        if value == "/api/v1/capabilities":
            return
        # Fixture links use plain opaque IDs. Reject ambiguous paths before
        # a client can normalize them to a different resource or node.
        path = parts.path.split("/")
        assert all(segment not in {"", ".", ".."} for segment in path[3:])
        assert "%" not in parts.path and "\\" not in parts.path
        query = parse_qs(parts.query, keep_blank_values=True)
        assert all(len(values) == 1 for values in query.values())
        if path[3] == "nodes":
            assert len(path) >= 5 and path[4] == node
            assert "node_id" not in query
        else:
            assert query.get("node_id") == [node]


def check_exchange(spec, exchange, full=False):
    if "consumer" in exchange:
        return
    path, method, path_item, operation = operations(spec)[exchange["operation"]]
    supplied = {
        "path": exchange.get("path", {}),
        "query": exchange.get("query", {}),
        "header": headers_for(exchange),
    }
    assert set(re.findall(r"{([^}]+)}", path)) == set(supplied["path"])
    parameters = [
        deref(spec, p)
        for p in path_item.get("parameters", []) + operation.get("parameters", [])
    ]
    for parameter in parameters:
        source = supplied[parameter["in"]]
        name = parameter["name"]
        assert not parameter.get("required") or name in source, name
        if name in source:
            validate(spec, source[name], parameter["schema"], full)
    query_names = {p["name"] for p in parameters if p["in"] == "query"}
    assert supplied["query"].keys() <= query_names
    if method != "get":
        assert "Idempotency-Key" in supplied["header"]
        assert supplied["header"]["Content-Length"] <= 1048576
    if "requestBody" in operation:
        body = deref(spec, operation["requestBody"])
        assert "request" in exchange
        validate(
            spec,
            exchange["request"],
            body["content"]["application/json"]["schema"],
            full,
        )
    else:
        assert "request" not in exchange
    response = deref(
        spec,
        operation["responses"].get(
            str(exchange["status"]), operation["responses"].get("default")
        ),
    )
    if "stream" in exchange:
        assert "text/event-stream" in response["content"]
        for frame in exchange["stream"]:
            validate(spec, frame, response["x-data-schema"], full)
    else:
        validate(
            spec,
            exchange["response"],
            response["content"]["application/json"]["schema"],
            full,
        )
        for name, value in exchange.get("response_headers", {}).items():
            header = deref(spec, response["headers"][name])
            validate(spec, value, header["schema"], full)
    if exchange["status"] == 202:
        assert exchange["response_headers"]["Location"] == exchange["response"]["self"]
    if exchange["status"] == 412:
        assert exchange["response"]["error"]["code"] == "revision_conflict"
    if exchange["status"] == 403:
        assert exchange["response"]["error"]["current_revision"] is None
        assert exchange["response"]["error"]["resync"] is None
    node = supplied["path"].get("node_id", supplied["query"].get("node_id"))
    check_links(exchange.get("response"), node)


def binding(spec, exchange):
    path, method, _, _ = operations(spec)[exchange["operation"]]
    value = {
        "method": method,
        "route": path,
        "path": exchange.get("path", {}),
        "query": exchange.get("query", {}),
        "if_match": exchange.get("headers", {}).get("If-Match"),
        "body": exchange.get("request"),
    }
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def example_digest(value):
    """JCS-equivalent only for the fixture's ASCII strings and safe integers."""

    def bounded(item):
        if isinstance(item, dict):
            for key, value in item.items():
                assert key.isascii()
                bounded(value)
        elif isinstance(item, list):
            for value in item:
                bounded(value)
        elif isinstance(item, str):
            assert item.isascii()
        else:
            assert (
                item is None
                or type(item) is bool
                or (type(item) is int and abs(item) <= 9007199254740991)
            )

    bounded(value)
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def audit_walkthrough(spec, fixtures):
    """Check cross-exchange evidence; never pretend this runs the promised server."""
    rows = expand(fixtures, fixtures["walkthrough"])
    by_id = {row["id"]: row for row in rows}
    reviews = {}
    consumed = set()
    keys = {}
    configuration = None
    desired = None
    for row in rows:
        if "consumer" in row:
            assert by_id["ready"]["response"]["state"] == "ready"
            model = fixtures["consumers"][row["consumer"]]["request"]["model"]
            assert (
                model
                == by_id["ready"]["response"]["configuration"]["instances"][0]["alias"]
            )
            continue
        check_exchange(spec, row)
        if row["operation"] in {"getDeployment", "proposeDeployment"}:
            configuration = row["response"]["configuration"]
            desired = row["response"]["desired"]
        if "key" in row:
            key = key_for(row)
            digest = binding(spec, row)
            if key in keys:
                assert keys[key] == (digest, row["response"])
                assert row["response_headers"]["Idempotency-Replayed"] is True
            else:
                keys[key] = (digest, row["response"])
        if row["operation"] in {"reviewProvisioning", "reviewDeployment"}:
            plan = row["response"]
            if row["operation"] == "reviewProvisioning":
                payload = {
                    "node_id": plan["node_id"],
                    "action": "provision",
                    "manifest": row["request"],
                }
            else:
                revision = row["headers"]["If-Match"].split("/")[-1][:-1]
                payload = {
                    "node_id": plan["node_id"],
                    "deployment_id": row["path"]["deployment_id"],
                    "revision": revision,
                    "review": row["request"],
                    "configuration": desired
                    if plan["action"] == "apply"
                    else configuration,
                }
                assert {
                    "node_id": plan["node_id"],
                    "id": row["path"]["deployment_id"],
                    "revision": revision,
                } in plan["revisions"]
            assert plan["payload_digest"] == example_digest(payload)
            assert plan["scope_fingerprint"] == example_digest(
                {key: plan[key] for key in ("node_id", "revisions", "effects")}
            )
            assert plan["expires_at"] > fixtures["clock"]
            assert (
                plan["effects"]["required_permissions"]
                == operations(spec)[
                    "provisionNode"
                    if plan["action"] == "provision"
                    else plan["action"] + "Deployment"
                ][3]["x-required-permissions"]
            )
            reviews[plan["plan_token"]] = (plan, row)
        if row["operation"] in {
            "provisionNode",
            "startDeployment",
            "applyDeployment",
            "stopDeployment",
        }:
            approval = row["request"]
            plan, review = reviews[approval["plan_token"]]
            assert plan["node_id"] == row.get("path", {}).get(
                "node_id", row.get("query", {}).get("node_id")
            )
            assert plan["action"] == row["response"]["kind"]
            for field in ("payload_digest", "scope_fingerprint"):
                assert plan[field] == approval[field]
            assert review.get("headers", {}).get("If-Match") == row.get(
                "headers", {}
            ).get("If-Match")
            if approval["plan_token"] in consumed:
                assert (
                    row.get("response_headers", {}).get("Idempotency-Replayed") is True
                )
            consumed.add(approval["plan_token"])
    created = by_id["created"]["response"]
    proposed = by_id["propose"]["response"]
    applied = by_id["applied"]["response"]
    assert by_id["empty"]["response"]["items"] == []
    assert by_id["provision-job"]["response"]["state"] == "succeeded"
    assert proposed["configuration"] == created["configuration"]
    assert proposed["applied_revision"] == created["revision"]
    assert (
        int(created["revision"]) < int(proposed["revision"]) < int(applied["revision"])
    )
    assert applied["configuration"] == proposed["desired"]
    assert applied["desired"] is None
    assert applied["revision"] == applied["applied_revision"]
    assert by_id["stopped"]["response"]["configuration"] == applied["configuration"]
    assert by_id["stopped"]["response"]["state"] == "unloaded"
    assert by_id["stopped"]["response"]["allocation_id"] is None
    assert by_id["stop-done"]["response"]["state"] == "succeeded"
    assert fixtures["consumers"]["chat"]["frames"][-1] == "[DONE]"
    assert (
        fixtures["consumers"]["chat"]["on_disconnect"]
        == "cancel_selected_request_without_replay"
    )
    return by_id, keys, consumed


def audit_failures(spec, fixtures):
    by_id, keys, consumed = audit_walkthrough(spec, fixtures)
    current = by_id["stopped"]["response"]["revision"]
    for row in expand(fixtures, fixtures["failures"]):
        check_exchange(spec, row)
        code = row["response"]["error"]["code"]
        if row["id"] == "stale-update":
            assert (
                row["headers"]["If-Match"]
                != f'"node-example/deployment-example/{current}"'
            )
            assert row["status"] == 412 and code == "revision_conflict"
        elif row["id"] == "invalid-token":
            assert row["request"]["plan_token"] not in consumed
            assert row["status"] == 409 and code == "plan_invalid"
        elif row["id"] == "scope-denied":
            assert row["query"]["node_id"] != "node-example"
            assert row["status"] == 403 and code == "scope_denied"
        elif row["id"] == "key-conflict":
            assert binding(spec, row) != keys[key_for(row)][0]
            assert code == "operation_key_conflict"
        elif row["id"] == "key-expired":
            assert NOW_MS - row["key_time_ms"] > 300000
            assert code == "operation_key_expired"
        elif row["id"] == "cursor-expired":
            assert row["status"] == 410 and code == "cursor_expired"
        else:
            raise AssertionError("Failure scenario lacks a behavioral oracle")
    cancel = expand(fixtures, fixtures["cancellation"])
    for row in cancel:
        check_exchange(spec, row)
    assert cancel[0]["response"]["state"] == "running"
    assert cancel[1]["response"]["state"] == "stopping"
    terminal = cancel[2]["response"]
    assert terminal["state"] == "cancelled"
    assert terminal["result"]["cleanup_confirmed"] is True
    assert terminal["retained"] == by_id["provision-job"]["response"]["retained"]
    assert terminal["progress"]["completed_bytes"] < terminal["progress"]["total_bytes"]
    assert cancel[3]["response"] == by_id["start-done"]["response"]


def check_all(spec, fixtures, full=False):
    OpenAPI.model_validate(spec)
    for sample in fixtures["samples"].values():
        validate(
            spec,
            expand(fixtures, sample["value"]),
            {"$ref": f"#/components/schemas/{sample['schema']}"},
            full,
        )
    for group in ("walkthrough", "failures", "cancellation"):
        for row in expand(fixtures, fixtures[group]):
            check_exchange(spec, row, full)
    audit_failures(spec, fixtures)
    by_id = {
        row["id"]: row
        for group in ("walkthrough", "failures")
        for row in fixtures[group]
    }
    for command in fixtures["cli"]:
        rows = [by_id[ident] for ident in command["exchange_ids"]]
        assert command["exit"] == (
            1 if any(row["status"] >= 400 for row in rows) else 0
        )
        if command["argv"][0] == "start" and command["exit"] == 0:
            assert "--approve" in command["argv"]
            assert [row["operation"] for row in rows][-2:] == [
                "reviewDeployment",
                "startDeployment",
            ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--full",
        action="store_true",
        help="Use the isolated OpenAPI and JSON Schema validators.",
    )
    args = parser.parse_args()
    spec, fixtures = load()
    if args.full:
        from openapi_spec_validator import validate as validate_openapi

        validate_openapi(copy.deepcopy(spec))
    check_all(spec, fixtures, full=args.full)
    print("Management schema, examples, CLI exchanges and cross-step bindings passed.")


if __name__ == "__main__":
    main()
