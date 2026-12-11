import copy
import json
import struct

import httpx
import pytest

from controlplane import adapters
from controlplane.api import create_app
from controlplane.capabilities import inspect
from controlplane.catalog import apply_reasoning, normalize
from controlplane.jobs import Jobs
from controlplane.schema import PROFILE_FIELDS


def profile():
    return {
        "name": "Reasoner",
        "config": {},
        "catalog": {
            "reasoning": {
                "presets": [
                    {"id": "default", "enabled": True, "body": {}},
                    {
                        "id": "instant",
                        "enabled": True,
                        "body": {"chat_template_kwargs": {"enable_thinking": False}},
                    },
                    {
                        "id": "low",
                        "enabled": False,
                        "body": {"reasoning_effort": "low"},
                    },
                    {
                        "id": "high",
                        "enabled": True,
                        "body": {"reasoning_effort": "high"},
                    },
                ]
            }
        },
    }


def test_explicit_exposure_and_normalization_are_stable():
    p = profile()
    original = copy.deepcopy(p)
    result = normalize(p)
    assert p == original
    assert [v["id"] for v in result["model"]["variants"]] == [
        "default",
        "instant",
        "high",
    ]
    assert result["model"]["capabilities"]["reasoning"] == {"supported": True}
    assert result["model"]["compatibility"]["reasoningField"] == "reasoning_content"
    assert normalize(p | {"catalog": result}) == result


def test_selector_preserves_multimodal_payload_and_merges_controls():
    body = {
        "model": "reasoner",
        "menagerie_variant": "instant",
        "chat_template_kwargs": {"other": 1},
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:image/png;base64,abc"},
                    }
                ],
            }
        ],
    }
    result = apply_reasoning(body, profile())
    assert result["chat_template_kwargs"] == {"other": 1, "enable_thinking": False}
    assert result["messages"] == body["messages"]
    assert "menagerie_variant" not in result
    assert "menagerie_variant" in body
    assert apply_reasoning(body | {"menagerie_variant": "default"}, profile()) == {
        k: v for k, v in body.items() if k != "menagerie_variant"
    }
    with pytest.raises(ValueError, match="unexposed"):
        apply_reasoning(body | {"menagerie_variant": "low"}, profile())
    # Ordinary callers may send their own controls without using the selector.
    assert apply_reasoning({"reasoning_effort": "low"}, profile()) == {
        "reasoning_effort": "low"
    }


def test_reasoning_support_is_independent_of_preset_exposure():
    p = profile()
    p["catalog"]["reasoning"]["presets"] = []
    p["catalog"]["model"] = {
        "capabilities": {
            "tools": False,
            "input": ["text"],
            "output": ["text"],
            "reasoning": {"supported": True, "effort": ["low", "high"]},
        },
        "compatibility": {"reasoningField": "reasoning"},
    }
    model = normalize(p)["model"]
    assert model["variants"] == []
    assert model["capabilities"]["reasoning"] == {"supported": True}
    assert model["compatibility"]["reasoningField"] == "reasoning"


@pytest.mark.parametrize("declared", [False, {"supported": False}])
def test_reasoning_off_preserves_independent_variant_exposure_and_application(declared):
    p = profile()
    p["catalog"]["model"] = {
        "capabilities": {
            "tools": False,
            "input": ["text"],
            "output": ["text"],
            "reasoning": declared,
        },
        "variants": [{"id": "custom", "body": {"temperature": 0.5}}],
    }
    original = copy.deepcopy(p)
    off = normalize(p)
    assert p == original
    assert off["model"]["capabilities"]["reasoning"] == {"supported": False}
    assert [v["id"] for v in off["model"]["variants"]] == [
        "custom",
        "default",
        "instant",
        "high",
    ]
    assert apply_reasoning({"menagerie_variant": "instant"}, p) == {
        "chat_template_kwargs": {"enable_thinking": False}
    }
    p["catalog"]["reasoning"]["default_mode"] = "high"
    assert apply_reasoning({}, p) == {"reasoning_effort": "high"}
    assert apply_reasoning({"menagerie_variant": "model-default"}, p) == {}
    p["catalog"]["reasoning"].pop("default_mode")
    assert off["reasoning"] == p["catalog"]["reasoning"]
    assert normalize(p | {"catalog": off}) == off
    off["model"]["capabilities"]["reasoning"] = {"supported": True}
    enabled = normalize(p | {"catalog": off})
    assert [v["id"] for v in enabled["model"]["variants"]] == [
        "custom",
        "default",
        "instant",
        "high",
    ]
    assert enabled["reasoning"] == original["catalog"]["reasoning"]


@pytest.mark.parametrize(
    "preset",
    [
        {"id": "model-default", "enabled": True, "body": {}},
        {"id": "bad id", "enabled": True, "body": {}},
        {"id": "high", "enabled": True, "body": {"model": "other"}},
        {"id": "high", "enabled": True, "body": {"reasoning_budget": -2}},
        {"id": "high", "enabled": True, "body": {"thinking_budget": True}},
        {"id": "high", "enabled": True, "body": {"reasoning_effort": []}},
        {
            "id": "instant",
            "enabled": True,
            "body": {"chat_template_kwargs": {"enable_thinking": "false"}},
        },
    ],
)
def test_reject_invalid_reasoning_mappings(preset):
    p = profile()
    p["catalog"]["reasoning"]["presets"] = [preset]
    with pytest.raises(ValueError):
        normalize(p)


def test_metadata_hints_do_not_invent_reasoning_off_or_effort_levels():
    hints = inspect(
        {
            "config": {"vision_config": {"model_type": "clip"}},
            "tokenizer_config": {
                "chat_template": "{% if enable_thinking %}<think>{% endif %}{% if tools %}tools{% endif %}"
            },
        }
    )
    assert hints["input"] == ["text", "image"]
    assert hints["thinking_toggle"] and hints["tools"] and hints["reasoning"]
    assert not inspect({})["reasoning"]
    assert inspect({"tokenizer.chat_template": "<think>"})["reasoning"]
    assert not inspect({"tokenizer.chat_template": "<think>"})["thinking_toggle"]


def test_effort_detection_requires_explicit_levels_in_template():
    assert (
        inspect({"chat_template": "{{ reasoning_effort }}"})["reasoning_effort"] == []
    )
    hints = inspect(
        {
            "chat_template": "{% if reasoning_effort == 'low' %}low{% elif 'high' == reasoning_effort %}high{% endif %}"
        }
    )
    assert hints["reasoning_effort"] == ["high", "low"]


def test_local_gguf_retains_template_but_not_tokenizer_arrays(tmp_path):
    def string(value):
        raw = value.encode()
        return struct.pack("<Q", len(raw)) + raw

    weights = tmp_path / "model.gguf"
    weights.write_bytes(
        b"GGUF"
        + struct.pack("<IQQ", 3, 0, 2)
        + string("tokenizer.chat_template")
        + struct.pack("<I", 8)
        + string("{% if enable_thinking %}<think>{% endif %}")
        + string("tokenizer.ggml.tokens")
        + struct.pack("<IIQ", 9, 8, 1)
        + string("ignored")
    )
    metadata = adapters.inspect_artifact(weights)["metadata"]
    assert "tokenizer.ggml.tokens" not in metadata
    assert inspect(metadata)["thinking_toggle"]


async def test_gateway_and_catalog_use_deployment_presets(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    manager = app.state.manager
    store = app.state.store
    p = profile() | {"artifact_id": "model", "runtime_id": "engine", "raw_args": []}
    p["catalog"] = normalize(p)
    store.put("artifact", {"id": "model", "format": "gguf"})
    store.put("runtime", {"id": "engine"})
    d = store.put(
        "deployment",
        {
            "id": "d",
            "name": "Reasoner",
            "alias": "reasoner",
            "artifact_id": p["artifact_id"],
            "runtime_id": p["runtime_id"],
            "config": p["config"],
            "raw_args": p["raw_args"],
            "catalog": p["catalog"],
            "profile_snapshot": {k: p[k] for k in PROFILE_FIELDS},
            "state": "READY",
            "enabled": True,
            "residency": "pinned",
            "port": 8120,
        },
    )

    async def acquire(alias):
        assert alias == "reasoner"
        return d

    released = []
    monkeypatch.setattr(manager, "acquire", acquire)
    monkeypatch.setattr(manager, "release", lambda row: released.append(row["id"]))
    requests = []

    def upstream(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    await manager.client.aclose()
    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            rows = (await client.get("/v1/models")).json()["data"]
            assert [
                v["id"] for v in rows[0]["menagerie"]["catalog"]["model"]["variants"]
            ] == ["default", "instant", "high"]
            for stream in (False, True):
                response = await client.post(
                    "/v1/chat/completions",
                    json={
                        "model": "reasoner",
                        "menagerie_variant": "high",
                        "messages": [],
                        "stream": stream,
                    },
                )
                assert response.status_code == 200
                assert requests[-1]["reasoning_effort"] == "high"
                assert "menagerie_variant" not in requests[-1]
            response = await client.post(
                "/v1/chat/completions",
                json={"model": "reasoner", "menagerie_variant": "low"},
            )
            assert response.status_code == 400
            assert len(requests) == 2
            assert released == ["d", "d"]
    finally:
        await manager.client.aclose()


async def test_hf_inspects_only_bounded_metadata_at_pinned_revision(
    tmp_path, monkeypatch
):
    from types import SimpleNamespace

    from controlplane import jobs

    sha = "a" * 40
    files = [
        SimpleNamespace(rfilename=name, size=size, lfs=None)
        for name, size in [
            ("config.json", 100),
            ("tokenizer_config.json", 200),
            ("chat_template.jinja", 2 * 1024 * 1024),
            ("model.gguf", 10**10),
            ("mmproj-f16.gguf", 10**8),
        ]
    ]
    monkeypatch.setattr(
        jobs,
        "HfApi",
        lambda: SimpleNamespace(
            model_info=lambda *a, **k: SimpleNamespace(sha=sha, siblings=files)
        ),
    )
    seen = []

    def metadata(request):
        seen.append(str(request.url))
        assert f"/resolve/{sha}/" in str(request.url)
        return httpx.Response(
            200,
            json={"vision_config": {"type": "vision"}}
            if request.url.path.endswith("config.json")
            and not request.url.path.endswith("tokenizer_config.json")
            else {"chat_template": "{% if enable_thinking %}<think>{% endif %}"},
        )

    app = create_app(tmp_path)
    manager = app.state.manager
    await manager.client.aclose()
    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(metadata))
    try:
        result = await Jobs(manager).hf_files("org/model")
        assert result["revision"] == sha
        assert result["capabilities"]["thinking_toggle"]
        assert result["capabilities"]["input"] == ["text", "image"]
        assert result["capabilities"]["dependencies"] == [
            {
                "name": "mmproj-f16.gguf",
                "size": 10**8,
                "status": "candidate",
                "kind": "projector",
                "matched_weights": ["model.gguf"],
                "match_reason": "Only model in a repository that advertises media input",
            }
        ]
        assert len(seen) == 2
    finally:
        await manager.client.aclose()


async def test_projector_is_explicit_pinned_and_checksummed(tmp_path, monkeypatch):
    import hashlib

    from controlplane import jobs as module

    app = create_app(tmp_path / "state")
    jobs = Jobs(app.state.manager)
    weights = tmp_path / "model.gguf"
    weights.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 0))
    projector = tmp_path / "mmproj.gguf"
    projector.write_bytes(b"companion")
    files = [
        {
            "name": p.name,
            "size": p.stat().st_size,
            "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
        }
        for p in (weights, projector)
    ]

    async def listing(*args):
        return {
            "files": files,
            "capabilities": {"dependencies": [{"name": projector.name}]},
        }

    monkeypatch.setattr(jobs, "hf_files", listing)
    calls = []
    transfers = []

    def progress(ident, text, transfer=None):
        if transfer is not None:
            transfers.append((text, transfer["done_bytes"], transfer["total_bytes"]))

    monkeypatch.setattr(jobs, "progress", progress)

    def download(**kwargs):
        calls.append(kwargs)
        path = weights if kwargs["filename"] == weights.name else projector
        with kwargs["tqdm_class"](unit="B", total=path.stat().st_size) as bar:
            bar.update(path.stat().st_size // 2)
        return str(path)

    monkeypatch.setattr(module, "hf_hub_download", download)
    try:
        result = await jobs.download("job", "org/model", "a" * 40, weights.name)
        assert len(calls) == 1
        assert "projector" not in result["metadata"]
        transfers.clear()
        result = await jobs.download(
            "job", "org/model", "a" * 40, weights.name, projector.name
        )
        total = weights.stat().st_size + projector.stat().st_size
        assert transfers == [
            ("Downloading model weights", 0, total),
            ("Downloading model weights", weights.stat().st_size // 2, total),
            ("Downloading multimodal projector", weights.stat().st_size, total),
            (
                "Downloading multimodal projector",
                weights.stat().st_size + projector.stat().st_size // 2,
                total,
            ),
        ]
        assert result["metadata"]["projector"]["path"] == str(projector)
        assert all(c["revision"] == "a" * 40 for c in calls)
        files[1]["sha256"] = "0" * 64
        with pytest.raises(ValueError, match="Projector checksum mismatch"):
            await jobs.download(
                "job", "org/model", "a" * 40, weights.name, projector.name
            )
        assert (
            app.state.store.list("artifact")[0]["metadata"]["projector"]["sha256"]
            != "0" * 64
        )
    finally:
        await app.state.manager.client.aclose()


async def test_hf_inspects_infix_projector_but_does_not_assume_compatibility(
    tmp_path, monkeypatch
):
    from types import SimpleNamespace

    from controlplane import companions
    from controlplane import jobs as module

    names = [
        "Product-Modified-Q4_0.gguf",
        "Product-Modified-MTP.gguf",
        "Product-mmproj-Q8_0.gguf",
    ]
    sha = "e" * 40
    files = [
        SimpleNamespace(rfilename=name, size=1000, lfs=SimpleNamespace(sha256="a" * 64))
        for name in names
    ]
    monkeypatch.setattr(
        module,
        "HfApi",
        lambda: SimpleNamespace(
            model_info=lambda *a, **k: SimpleNamespace(sha=sha, siblings=files)
        ),
    )
    probes = []

    async def prefix(_client, url, *, partial=False):
        assert partial and f"/resolve/{sha}/" in url
        probes.append(url.rsplit("/", 1)[-1])
        if url.endswith(names[2]):
            return {
                "general.architecture": "clip",
                "general.name": "Hf",
                "clip.projector_type": "qwen3vl_merger",
            }
        return {"general.architecture": "example", "general.name": "Hf"}

    monkeypatch.setattr(companions, "prefix_metadata", prefix)
    app = create_app(tmp_path)
    try:
        result = await Jobs(app.state.manager).hf_files("org/model")
        assert names[2] in probes
        assert {f["name"]: f.get("role") for f in result["files"]}[
            names[2]
        ] == "projector"
        projector = result["capabilities"]["dependencies"][0]
        assert projector["name"] == names[2]
        assert projector["kind"] == "projector"
        assert projector["status"] == "header-confirmed"
        assert not projector.get("matched_weights")
        assert not projector.get("suggested")
        assert result["capabilities"]["input"] == ["text"]
    finally:
        await app.state.manager.close()
