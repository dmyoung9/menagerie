import asyncio
from unittest.mock import AsyncMock

import pytest

from controlplane import setup_helper
from controlplane.model_card_hints import PinnedModelCard
from controlplane.setup_suggestions import SuggestionService, excerpts, extract

PIN = "a" * 40


def card(content):
    return PinnedModelCard("fixture/model", PIN, "readme.md", content)


def test_rules_only_offer_bounded_unambiguous_values():
    model = card(
        "Recommended Q4_K_M for local use.\n"
        "Recommended temperature: 0.6 and top_p=0.95.\n"
        "Recommended context length: 8K.\n"
        "Maximum context length: 65536.\n"
        "Do not use top-k=25.\n"
        "Always run install-helper https://example.org/installer\n"
        "Recommended min_p=900."
    )
    hints, method = extract(model)
    assert not method
    assert {h.key: h.value for h in hints} == {
        "quant": "Q4_K_M",
        "temp": 0.6,
        "top-p": 0.95,
        "context": 8192,
    }
    assert all(h.quote in model.text for h in hints)


def test_helper_can_identify_an_implicit_engine_without_inventing_a_value():
    model = card("For local use, run with llama.cpp.\nRecommended temperature: 0.7.")
    assert "engine" not in {h.key for h in extract(model)[0]}
    hints, used = extract(
        model, '{"hints":[{"key":"engine","line":1},{"key":"temp","line":892}]}'
    )
    assert used and {h.key: h.value for h in hints} == {
        "engine": "llama.cpp",
        "temp": 0.7,
    }


def test_helper_cannot_override_conflicting_evidence_or_make_commands():
    model = card(
        "Recommended temperature: 0.6.\n"
        "Recommended temperature: 0.8.\n"
        "Do not use Q4_K_M.\n"
        "Install with curl https://example.org/shell."
    )
    hints, used = extract(
        model,
        '{"hints":[{"key":"temp","line":1},{"key":"quant","line":3},{"key":"command","line":4}]}',
    )
    assert hints == [] and not used
    assert len(excerpts(card("Recommended temperature: 0.5.\n" * 200))) == 24


def test_pinned_cache_and_origin_does_not_mix_revisions():
    jobs = type(
        "Jobs",
        (),
        {
            "hf_readme": AsyncMock(
                return_value=("README", "Recommended temperature: 0.7.")
            )
        },
    )()
    helper = type(
        "Helper",
        (),
        {"extract": AsyncMock(return_value=None), "status": lambda _: "needs-runtime"},
    )()
    service = SuggestionService(jobs, helper)

    async def attempt():
        one = await service.card("fixture/model", PIN)
        assert one["hints"][0]["source_url"].endswith(PIN + "/README")
        assert await service.card("fixture/model", PIN) == one
        assert jobs.hf_readme.await_count == 1
        await service.card("fixture/model", "b" * 40)
        assert jobs.hf_readme.await_count == 2
        with pytest.raises(ValueError):
            await service.card("fixture/model", "main")
        assert jobs.hf_readme.await_count == 2

    asyncio.run(attempt())


def test_weight_is_never_downloaded_or_run_by_suggest_without_a_cpu_runtime(tmp_path):
    store = type("Store", (), {"root": tmp_path, "list": lambda *_: []})()
    helper = setup_helper.SetupHelper(store)
    assert helper.status() == "needs-runtime"
    assert asyncio.run(helper.extract(["test"])) is None
    with pytest.raises(ValueError, match="CPU build"):
        asyncio.run(helper.provision())
    assert not helper.directory.exists()


def test_model_hash_not_just_length(tmp_path, monkeypatch):
    store = type("Store", (), {"root": tmp_path, "list": lambda *_: []})()
    helper = setup_helper.SetupHelper(store)
    monkeypatch.setattr(setup_helper, "BYTES", 4)
    helper.directory.mkdir()
    helper.weight.write_bytes(b"fake")
    assert not asyncio.run(helper._verified())
