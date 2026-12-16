"""Small black-box replay shared by the baseline and future conformance runners."""

import copy
import json

from compatibility_inventory import FIXTURES


def normalize(value, replacements=None, path=()):
    """Replace allowlisted field paths, with typed expected values."""
    replacements = replacements or {}
    if path in replacements:
        if not path or path[-1] not in {
            "ts",
            "created_at",
            "started_at",
            "ended_at",
            "job_id",
        }:
            raise ValueError("Only clock and job-ID fields may be normalized")
        original, replacement = replacements[path]
        if type(value) not in {str, int, float, type(None)} or type(
            replacement
        ) not in {str, int, float, type(None)}:
            raise ValueError("Only scalar values may be normalized")
        if type(value) is not type(original) or value != original:
            raise ValueError("Unexpected variable value")
        return replacement
    if isinstance(value, dict):
        return {
            key: normalize(item, replacements, path + (key,))
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [
            normalize(item, replacements, path + (index,))
            for index, item in enumerate(value)
        ]
    return value


def assert_response(response, expected):
    assert response.status_code == expected["status"]
    assert response.json() == expected["body"]


def assert_routes(actual, expected):
    assets = {"GET /favicon.svg", "GET /logo.png", "GET /logo-mono.png"}
    assert expected - assets <= actual
    assert actual - assets <= expected


def seed(store, state):
    records = json.loads((FIXTURES / "layout4.json").read_text())
    for kind, rows in records.items():
        for row in rows:
            row = copy.deepcopy(row)
            if kind == "artifact":
                weights = state / "synthetic.gguf"
                weights.write_bytes(b"synthetic; not model weights")
                row["local_path"] = str(weights)
            if kind == "runtime":
                row["executable"] = str(state / "not-an-engine")
            store.put(kind, row)


def assert_catalog(body):
    assert body["object"] == "list"
    assert [row["id"] for row in body["data"]] == ["synthetic-model"]
    assert body == json.loads((FIXTURES / "catalog.json").read_text())
