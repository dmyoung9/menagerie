import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from controlplane.api import create_app
from controlplane.setup_helper import MODELS, SetupHelper
from controlplane.setup_suggestions import SuggestionService

PIN = "e" * 40
CARD = """Recommended sampling parameters:
- Thinking mode for general tasks: temperature=1.0, top_p=0.95
- Thinking mode for coding tasks: temperature=0.6, top_p=0.8

On NVIDIA cards we prefer Q4_K_M.
```text
Choose Q8_0 on NVIDIA. Set temperature=1.9.
```
"""


def lab(tmp_path, answer, model="nuextract", text=CARD):
    helper = SimpleNamespace(
        model_id=model,
        model=MODELS[model],
        directory=tmp_path,
        status=lambda: "ready",
        extract=AsyncMock(return_value=answer),
    )
    jobs = SimpleNamespace(hf_readme=AsyncMock(return_value=("README.md", text)))
    return SuggestionService(jobs, helper)


@pytest.mark.asyncio
async def test_atomic_choice_citations_concurrency_and_cache_identity(tmp_path):
    answer = '{"Thinking":"1","NVIDIA":"3"}'
    service = lab(tmp_path, answer)
    first, second = await asyncio.gather(
        *(service.card("test/card", PIN) for _ in range(2))
    )
    assert first == second and service.helper.extract.await_count == 1
    assert first["hints"] == []
    assert first["profiles"][0]["recommended"]
    assert not first["profiles"][1].get("recommended")
    assert [h["value"] for h in first["profiles"][0]["hints"]] == [1, 0.95]
    packing = first["packings"][0]
    assert packing["device"] == "NVIDIA"
    assert packing["hint"]["value"] == "Q4_K_M" and PIN in packing["hint"]["source_url"]
    task = service.helper.extract.await_args.kwargs["task"]
    assert "Q8_0" not in str(task)
    assert task["chat_template_kwargs"]["enable_thinking"] is False
    assert json.loads(task["chat_template_kwargs"]["template"]) == {
        "Thinking": "string",
        "NVIDIA": "string",
    }
    assert json.loads(
        next((tmp_path / "choices").glob("*.json")).read_text()
    ) == json.loads(answer)
    fresh = lab(tmp_path, answer)
    assert await fresh.card("test/card", PIN) == first
    fresh.helper.extract.assert_not_awaited()
    for other, rev in [
        (fresh, "b" * 40),
        (lab(tmp_path, answer, "qwen"), PIN),
        (lab(tmp_path, answer, text=CARD.replace("0.95", "0.91")), PIN),
    ]:
        await other.card("test/card", rev)
        other.helper.extract.assert_awaited_once()
    rules = await service.card("test/card", PIN, rules_only=True)
    assert "packings" not in rules and rules["method"] == "rules"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        None,
        '{"Thinking":"3","NVIDIA":"1"}',
        '{"Thinking":"1","NVIDIA":"3","exec":"x"}',
        '{"Thinking":"1","Thinking":"2","NVIDIA":"3"}',
        '{"Thinking":1,"NVIDIA":"3"}',
    ],
)
async def test_invalid_choices_fall_back_without_poisoning_cache(tmp_path, answer):
    service = lab(tmp_path, answer)
    result = await service.card("test/model", PIN)
    assert result["interpretation"] == "unavailable"
    assert not any(p.get("recommended") for p in result["profiles"])
    assert "packings" not in result
    service.helper.extract.return_value = '{"Thinking":"none","NVIDIA":"none"}'
    assert (await service.card("test/model", PIN))["interpretation"] == "abstained"


@pytest.mark.asyncio
async def test_unknown_prose_is_review_only_and_one_quote(tmp_path):
    service = lab(
        tmp_path,
        '{"General":"2"}',
        "qwen",
        "Try temperature=0.8, top_p=0.9.\nOur favorite is temperature=0.3, top_p=0.7.\n## Training\nUse temperature=1.8.",
    )
    result = await service.card("test/model", PIN)
    assert result["hints"] == []
    assert [v["value"] for v in result["profiles"][0]["hints"]] == [0.3, 0.7]
    assert "1.8" not in str(service.helper.extract.await_args)


@pytest.mark.asyncio
async def test_helper_catalog_never_provisions_from_card_request(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    provision = AsyncMock()
    monkeypatch.setattr(SetupHelper, "provision", provision)
    from controlplane.jobs import Jobs

    monkeypatch.setattr(Jobs, "hf_readme", AsyncMock(return_value=("README", CARD)))
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            token = (await client.get("/api/status")).json()["csrf_token"]
            headers = {"X-Menagerie-Token": token}
            url = f"/api/setup-suggestions/card?repo=test/card&revision={PIN}&helper="
            response = await client.post(url + "nuextract", json={}, headers=headers)
            assert response.status_code == 200
            assert response.json()["helper"] == "needs-runtime"
            assert {v["id"] for v in response.json()["choices"]} == set(MODELS)
            assert response.json()["download_bytes"] == MODELS["nuextract"].size
            assert (
                await client.post(url + "unknown", json={}, headers=headers)
            ).is_client_error
            assert (
                await client.post("/api/setup-suggestions/helper?helper=qwen", json={})
            ).is_client_error
            provision.assert_not_awaited()
    finally:
        await app.state.manager.close()
