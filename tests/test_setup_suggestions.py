import asyncio
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from controlplane import setup_helper
from controlplane.model_card_hints import PinnedModelCard
from controlplane.setup_suggestions import SuggestionService, excerpts, extract

PIN = "a" * 40


def card(content):
    return PinnedModelCard("fixture/model", PIN, "readme.md", content)


def test_approximate_capacity_bounds_and_unordered_efforts_are_display_only():
    from controlplane.setup_suggestions import publisher_guidance

    model = card(
        "Supports a 256k context window.\n"
        "Use a **temperature below 0.1** for production.\n"
        "Adjust the reasoning effort (low, medium, high) to suit your use case."
    )
    assert extract(model) == ([], False)
    assert {v["key"]: v["value"] for v in publisher_guidance(model)} == {
        "approx_context": "256K",
        "temperature_bound": "0.1",
        "effort_options": "low, medium, high",
    }


def test_general_starting_temperature_does_not_overrule_production_bound():
    from controlplane.setup_suggestions import hint_result

    model = card(
        "Use a temperature below 0.1 for production.\n"
        "We recommend starting with a temperature of 0.1 for general use."
    )
    result = hint_result(model, extract(model)[0])
    assert result["hints"] == []
    assert result["guidance"][0]["value"] == "0.1"
    assert result["profiles"][0]["hints"][0]["value"] == 0.1


def test_task_specific_recipes_keep_all_four_scopes_and_avoid_engine_list():
    from controlplane.setup_suggestions import (
        published_profiles,
        publisher_guidance,
        publisher_settings,
    )

    model = card(
        "We recommend engines such as SGLang, KTransformers or vLLM.\n"
        "For `vllm`, you can use\n```sh\nserver --port 1234\n```\n"
        "> We recommend the following sampling parameters:\n"
        "> - Thinking mode for general tasks: temperature=1.0, top_k=20\n"
        "> - Thinking mode for precise coding tasks (e.g. WebDev): temperature=0.6, top_k=20\n"
        "> - Instruct (or non-thinking) mode for general tasks: temperature=0.7, top_k=20\n"
        "> - Instruct (or non-thinking) mode for reasoning tasks: temperature=1.0, top_k=40\n"
        "\nWe recommend an output length of 32,768 tokens for most queries. "
        "For benchmarking try 81,920 tokens.\n"
    )
    assert {
        item["label"]: [h["value"] for h in item["hints"]]
        for item in published_profiles(model)
    } == {
        "Thinking · general": [1, 20],
        "Thinking · precise coding": [0.6, 20],
        "Non-thinking · general": [0.7, 20],
        "Non-thinking · reasoning": [1, 40],
    }
    assert extract(model) == ([], False)
    assert "engine" not in publisher_settings(model, assisted=True)
    assert [(v["key"], v["value"]) for v in publisher_guidance(model)] == [
        ("output", 32768)
    ]


def test_labeled_sampling_tuple_and_prose_effort_do_not_require_helper():
    from controlplane.setup_suggestions import publisher_guidance

    model = card(
        "**Sampling parameters:** `temperature=0.1, top_p=1.0, top_k=50, min_p=0.0, repetition_penalty=1.1`.\n"
        "The model uses `xhigh` reasoning effort by default; use `medium` for shorter responses. `low` reasoning effort is not supported.\n"
        "## Training example\n**Sampling parameters:** temperature=1.4"
    )
    assert {h.key: h.value for h in extract(model)[0]} == {
        "temp": 0.1,
        "top-p": 1,
        "top-k": 50,
        "min-p": 0,
        "repeat-penalty": 1.1,
    }
    assert [v["value"] for v in publisher_guidance(model)] == ["xhigh,medium"]


@pytest.mark.asyncio
async def test_model_only_interpretation_is_reviewable_not_a_default():
    from types import SimpleNamespace

    prose = "The sweet spot for conversational use was temperature=0.72."
    jobs = SimpleNamespace(
        hf_readme=AsyncMock(
            return_value=("README", prose + "\nAvoid top_k=3.\n```sh\ntop_p=0.1\n```")
        )
    )
    helper = SimpleNamespace(
        status=lambda: "ready",
        extract=AsyncMock(
            return_value='{"hints":[{"key":"temp","line":1},{"key":"top-p","line":1}]}'
        ),
    )
    result = await SuggestionService(jobs, helper).card("fixture/model", PIN)
    helper.extract.assert_awaited_once_with([prose])
    assert result["hints"] == []
    assert result["profiles"] == [
        {
            "label": "Local helper · review",
            "hints": [
                {
                    "key": "temp",
                    "value": 0.72,
                    "quote": prose,
                    "source_url": card(prose).url.removesuffix("readme.md") + "README",
                }
            ],
        }
    ]


def test_publisher_guidance_keeps_capacity_and_client_settings_out_of_defaults():
    from controlplane.setup_suggestions import publisher_guidance

    model = card(
        "| Context length | 262K tokens |\n"
        "| Reasoning efforts | `xhigh` (default, most accurate) or `medium` or `low` |\n"
        "`low` reasoning effort is not supported.\n"
        "```bash\nexample -c 32768 -n 42\n```\n"
        "Set the context, up\nto 262144. `-n 16384` leaves room for reasoning.\n"
        "It thinks by default. For the server, tool calling, and\n"
        "image input with a projector, see the manual."
    )
    guidance = list(publisher_guidance(model))
    assert {g["key"]: g["value"] for g in guidance} == {
        "ceiling": 262144,
        "efforts": "xhigh,medium",
        "output": 16384,
        "tools": "Tool calling",
        "image": "Image input with projector",
        "mode": "Thinking",
    }
    assert all(g["quote"] in model.text for g in guidance)
    assert extract(model) == ([], False)


@pytest.mark.asyncio
async def test_helper_receives_late_unresolved_evidence_instead_of_intro():
    from types import SimpleNamespace

    late = "Start with temperature=0.65."
    jobs = SimpleNamespace(
        hf_readme=AsyncMock(
            return_value=("README", "Recommended top-k: 10.\n" * 1200 + late)
        )
    )
    helper = SimpleNamespace(
        status=lambda: "ready",
        extract=AsyncMock(return_value='{"hints":[{"key":"temp","line":1}]}'),
    )
    result = await SuggestionService(jobs, helper).card("fixture/model", PIN)
    helper.extract.assert_awaited_once_with([late])
    assert result["method"] == "local-model"
    assert {h["key"]: h["value"] for h in result["hints"]} == {
        "top-k": 10,
        "temp": 0.65,
    }


def test_rules_only_offer_bounded_unambiguous_values():
    model = card(
        "Recommended Q4_K_M for local use.\n"
        'Recommended --temp 0.6 and "top_p": 0.95.\n'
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
    monkeypatch.setattr(helper, "model", replace(helper.model, size=4))
    helper.directory.mkdir()
    helper.weight.write_bytes(b"fake")
    assert not asyncio.run(helper._verified())
    assert helper._corrupt is not None


def test_full_card_keeps_mode_presets_separate_and_rejects_example_values():
    from controlplane.setup_suggestions import published_profiles

    model = card(
        "---\ntemperature: 1.9\n---\n"
        "# Documentation\n"
        + ("A historical release note.\n" * 1900)
        + "\n## Generation parameters\n"
        "Recommended sampling parameters:\n"
        "> - Thinking Mode: `temperature=1.0`, `top_p=0.95`, `min_p=0.05`.\n"
        "> - Non-thinking Mode: `temperature=0.7`, `top_p=0.8`, `min_p=0.0`.\n"
        "\n## Example\n```text\nRecommended top-k: 13\n```\n"
        "Native context length: 1,048,576.\n"
        "Description. <!-- Recommended temperature: 0.02. -->\n"
    )
    assert extract(model) == ([], False)
    assert {
        profile["label"]: {row["key"]: row["value"] for row in profile["hints"]}
        for profile in published_profiles(model)
    } == {
        "Thinking": {"temp": 1, "top-p": 0.95, "min-p": 0.05},
        "Non-thinking": {"temp": 0.7, "top-p": 0.8, "min-p": 0},
    }


def test_speech_sampling_is_not_a_text_deployment_default():
    from controlplane.setup_suggestions import published_profiles

    model = card(
        "Recommended sampling: greedy decoding (temperature 0) for text output. "
        "For speech output, audio temperature 0.4 and audio repetition penalty 1.2."
    )
    assert extract(model) == ([], False)
    assert [p["label"] for p in published_profiles(model)] == [
        "Text output",
        "Speech output",
    ]


def test_rule_scan_reaches_beyond_old_sample_and_rejects_generic_engine_for_fork_quants():
    model = card(
        "Historical background.\n" * 1500 + "Recommended engine: llama.cpp.\n"
        "Optional build variants: PQ2_0 and PTQ1_0.\n"
        "Recommended presence_penalty=-0.1 and repetition_penalty=1.05."
    )
    assert {h.key: h.value for h in extract(model)[0]} == {
        "presence-penalty": -0.1,
        "repeat-penalty": 1.05,
    }


def test_model_cannot_promote_limits_or_conditional_values_to_defaults():
    model = card(
        "Recommended top-p: 0.95.\n"
        "Maximum context length: 1048576.\n"
        "For speech output, use temperature=0.4.\n"
        "Don't use top_k=123."
    )
    hints, used = extract(
        model,
        '{"hints":[{"key":"context","line":2},{"key":"temp","line":3},{"key":"top-k","line":4}]}',
    )
    assert [(h.key, h.value) for h in hints] == [("top-p", 0.95)]
    assert not used


def test_model_is_not_credited_for_a_duplicate():
    hints, used = extract(
        card("Recommended temperature: 0.7."),
        '{"hints":[{"key":"temp","line":1}]}',
    )
    assert hints[0].value == 0.7
    assert not used


@pytest.mark.asyncio
async def test_rules_only_short_circuit_does_not_run_a_ready_helper():
    from types import SimpleNamespace

    helper = SimpleNamespace(status=lambda: "ready", extract=AsyncMock())
    jobs = SimpleNamespace(
        hf_readme=AsyncMock(
            return_value=("README.md", "Recommended temperature: 0.65.")
        )
    )
    service = SuggestionService(jobs, helper)
    result = await service.card("fixture/model", PIN)
    assert result["method"] == "rules"
    assert result["hints"][0]["value"] == 0.65
    helper.extract.assert_not_awaited()


def test_published_preset_reads_scoped_setting_lists_without_benchmark_or_engine_examples():
    from controlplane.setup_suggestions import published_profiles

    model = card(
        "## Recommended generation settings\n"
        "### Thinking mode\n"
        "- Temperature: 0.7\n"
        "- Top P: 0.95\n"
        "#### Benchmarks\n"
        "- Temperature: 1.6\n"
        "### Non-thinking mode\n"
        "- Temperature: 0.3\n"
        "- Min P: 0.05\n"
        "#### vLLM\n"
        "- Top P: 0.31\n"
        "## Native limits\n"
        "Native context length: 131072\n"
    )
    profiles = {
        p["label"]: {h["key"]: h["value"] for h in p["hints"]}
        for p in published_profiles(model)
    }
    assert profiles == {
        "Thinking": {"temp": 0.7, "top-p": 0.95},
        "Non-thinking": {"temp": 0.3, "min-p": 0.05},
    }
    assert extract(model) == ([], False)


def test_warning_after_a_verified_mode_tuple_is_not_part_of_the_suggestion():
    from controlplane.setup_suggestions import published_profiles

    model = card(
        "> For thinking mode, use `Temperature=0.6`, `TopP=0.95` and `MinP=0`. "
        "**DO NOT use greedy decoding**. See [more](https://example.org/guide).\n"
        "> For non-thinking mode, we suggest `Temperature=0.7`.\n"
        "> For thinking mode, do not use `MinP=0.99`.\n"
    )
    profiles = {
        p["label"]: {h["key"]: h for h in p["hints"]} for p in published_profiles(model)
    }
    assert profiles["Thinking"]["temp"]["value"] == 0.6
    assert profiles["Thinking"]["min-p"]["value"] == 0
    assert "DO NOT" not in profiles["Thinking"]["temp"]["quote"]
    assert profiles["Non-thinking"]["temp"]["value"] == 0.7
    assert extract(model) == ([], False)
