"""Bounded JSON codec and a small validator for the committed schema vocabulary."""

import hashlib
import json
import re
from pathlib import Path

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "node_protocol"
SCHEMA = json.loads((FIXTURES / "schema.json").read_text(encoding="utf-8"))
MAX_INTEGER = 2**53 - 1
# Bounded UTF-8 text fields (serve input, stream data): at most 16 KiB per data
# frame per docs/architecture/node-protocol.md, matching the schema's
# maxLength: 16384.
MAX_MESSAGE_BYTES = 16384


class ProtocolError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def require(condition, code):
    if not condition:
        raise ProtocolError(code)


def canonical(value):
    """The contract excludes floats, so this is not general RFC 8785 JSON."""

    def check(item):
        if isinstance(item, dict):
            require(all(isinstance(k, str) for k in item), "invalid_message")
            for child in item.values():
                check(child)
        elif isinstance(item, list):
            for child in item:
                check(child)
        elif type(item) is int:
            require(0 <= item <= MAX_INTEGER, "invalid_message")
        else:
            require(
                item is None or type(item) in (bool, str),
                "invalid_message",
            )

    check(value)
    try:
        return json.dumps(
            value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode("utf-8")
    except UnicodeError:
        raise ProtocolError("invalid_message") from None


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "invalid_message")
        result[key] = value
    return result


def decode(data):
    require(len(data) <= 65536, "invalid_message")
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=_pairs)
        canonical(value)
        validate(value)
        return value
    except (ValueError, UnicodeError, RecursionError):
        raise ProtocolError("invalid_message") from None


def validate(value, schema=None):
    """Implement only the JSON Schema keywords used by this proof's schema."""
    schema = SCHEMA if schema is None else schema
    if "$ref" in schema:
        return validate(value, SCHEMA["$defs"][schema["$ref"].split("/")[-1]])
    if "oneOf" in schema:
        matches = 0
        for choice in schema["oneOf"]:
            try:
                validate(value, choice)
                matches += 1
            except ProtocolError:
                pass
        require(matches == 1, "invalid_message")
        return
    if "const" in schema:
        require(value == schema["const"], "invalid_message")
    if "enum" in schema:
        require(value in schema["enum"], "invalid_message")
    kind = schema.get("type")
    types = {
        "object": dict,
        "array": list,
        "string": str,
        "integer": int,
        "boolean": bool,
    }
    if kind:
        require(type(value) is types[kind], "invalid_message")
    if kind == "object":
        properties = schema["properties"]
        require(set(schema.get("required", [])) <= value.keys(), "invalid_message")
        require(set(value) <= properties.keys(), "invalid_message")
        for key, child in value.items():
            validate(child, properties[key])
    elif kind == "array":
        require(len(value) <= schema.get("maxItems", 1024), "invalid_message")
        for child in value:
            validate(child, schema["items"])
    elif kind == "string":
        if schema.get("maxLength") == MAX_MESSAGE_BYTES:
            require(len(value.encode("utf-8")) <= MAX_MESSAGE_BYTES, "invalid_message")
        require(
            schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 65536),
            "invalid_message",
        )
        if "pattern" in schema:
            require(
                re.fullmatch(schema["pattern"], value) is not None, "invalid_message"
            )
    elif kind == "integer":
        require(
            schema.get("minimum", 0) <= value <= schema.get("maximum", MAX_INTEGER),
            "invalid_message",
        )
