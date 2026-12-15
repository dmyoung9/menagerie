import json
from dataclasses import replace

import pytest

from controlplane.model_card_hints import (
    MAX_CARD_BYTES,
    MAX_RESPONSE_BYTES,
    HintCache,
    PinnedModelCard,
    advisory_hints,
    extractor_input,
    parse_extraction,
)

VISION = "Image input requires the vision/projector-Q8.gguf projector."
AUDIO = "Audio input works with the built-in audio encoder."
BUILD = "The publisher requires runtime build v1.42-cpu."
PROJECTOR = {
    "kind": "companion",
    "role": "projector",
    "filename": "vision/projector-Q8.gguf",
    "quote": VISION,
}
BUILT_IN = {
    "kind": "modality",
    "direction": "input",
    "modality": "audio",
    "support": "built_in",
    "quote": AUDIO,
}
ENGINE = {"kind": "engine", "build": "v1.42-cpu", "quote": BUILD}


@pytest.fixture
def card():
    return PinnedModelCard(
        "publisher/model", "a" * 40, "README.md", "\n".join((VISION, AUDIO, BUILD))
    )


def output(*hints):
    return json.dumps({"hints": hints})


def test_caps_unicode_prompt_and_keeps_fixed_instruction_separate(card):
    long = replace(card, text="🎨" * MAX_CARD_BYTES + AUDIO)
    request = extractor_input(long)
    assert len(request["card"].encode("utf8")) <= MAX_CARD_BYTES
    assert AUDIO not in request["instruction"]
    assert parse_extraction(long, output(BUILT_IN)) is None
    assert request["schema"]["additionalProperties"] is False


@pytest.mark.parametrize("revision", ["main", "v1", "a" * 39, "../foo"])
def test_requires_pinned_revision(card, revision):
    with pytest.raises(ValueError):
        replace(card, revision=revision)


def test_quotes_and_reresolves_inventories_per_variant(card):
    extracted = parse_extraction(card, output(PROJECTOR, BUILT_IN, ENGINE))
    report = advisory_hints(
        card,
        extracted,
        known_capabilities={"input_audio": {"status": "unknown"}},
        compatible_files={PROJECTOR["filename"]: "projector"},
        compatible_builds=["v1.42-cpu"],
    )
    assert [hint["kind"] for hint in report] == ["companion", "modality", "engine"]
    assert {hint["label"] for hint in report} == {"Publisher says"}
    assert report[0]["source_url"].endswith(f"/blob/{card.revision}/README.md")
    # A file of the wrong role, another engine, and stronger capability evidence
    # override suggestions without mutating the persisted, raw extraction.
    assert (
        advisory_hints(
            card,
            extracted,
            known_capabilities={"input_audio": False},
            compatible_files={PROJECTOR["filename"]: "draft"},
            compatible_builds=["v1.41-cpu"],
        )
        == []
    )


@pytest.mark.parametrize(
    "hint",
    [
        {**PROJECTOR, "filename": "vision/fabricated.gguf"},
        {**PROJECTOR, "filename": "../../projector.gguf"},
        {**PROJECTOR, "filename": "https://example.test/projector.gguf"},
        {**PROJECTOR, "quote": "A quote absent from the source."},
        {**BUILT_IN, "command": "execute anything"},
        {**BUILT_IN, "direction": "output", "support": "needs_projector"},
        {**BUILT_IN, "modality": "unknown"},
        {**ENGINE, "build": "v1.42-cpu --flag"},
    ],
)
def test_rejects_invalid_or_unquoted_hints(card, hint):
    assert parse_extraction(card, output(hint, BUILT_IN)) is None


def test_rejects_duplicate_keys_conflicting_entries_and_oversize(card):
    for raw in (
        '{"hints":[],"hints":[]}',
        '{"hints":[],"tool":"download"}',
        " " * (MAX_RESPONSE_BYTES + 1),
        output(BUILT_IN, {**BUILT_IN, "support": "unsupported"}),
        output(*([BUILT_IN] * 13)),
    ):
        assert parse_extraction(card, raw) is None


def test_cache_invalidation_empty_result_and_lru(card):
    cache = HintCache(limit=1)
    assert cache.get(card, "worker-v1") is None
    assert cache.remember(card, "worker-v1", "invalid") is None
    assert cache.get(card, "worker-v1") is None
    assert cache.remember(card, "worker-v1", output()) == ()
    assert cache.get(card, "worker-v1") == ()
    assert cache.get(card, "worker-v2") is None
    assert cache.get(replace(card, revision="b" * 40), "worker-v1") is None
    assert cache.get(replace(card, text="Different bytes"), "worker-v1") is None
    assert cache.remember(card, "worker-v2", output(BUILT_IN))
    assert cache.get(card, "worker-v1") is None
    assert cache.get(card, "worker-v2")
