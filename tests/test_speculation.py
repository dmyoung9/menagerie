import io
import struct

from controlplane import adapters, speculation
from controlplane.api import capture_request_timings, create_app
from controlplane.companions import draft_matches


def test_methods_come_from_spec_type_own_help_line():
    examples = "--example ngram-cache,draft-mtp\n"
    assert speculation.advertised_methods(examples) == []
    for metavar in (
        "[none|draft-simple|ngram-simple]",
        "none,draft-simple,ngram-simple",
    ):
        schema = adapters.option_schema(
            {"engine": "llama.cpp"},
            ["spec-type"],
            f"{examples}--spec-type {metavar}     (default: none)\n",
        )
        assert schema["spec-type"]["choices"] == [
            "none",
            "draft-simple",
            "ngram-simple",
        ]
    assert speculation.advertised_methods("--spec-type METHOD\n") == []


def test_validation_keeps_existing_combinations_and_requires_external_draft():
    modes = ["none", "draft-simple", "ngram-simple", "draft-mtp"]
    assert (
        "compatible local draft"
        in speculation.validate({"spec-type": "draft-simple"}, modes)[0]
    )
    assert not speculation.validate(
        {"spec-type": "draft-simple", "model-draft": "/models/known.gguf"}, modes
    )
    assert not speculation.validate({"spec-type": "draft-mtp"}, modes)
    assert not speculation.validate({"spec-type": "ngram-simple"}, modes)
    assert not speculation.validate({"spec-type": "draft-mtp,ngram-simple"}, modes)
    assert speculation.validate({"spec-type": "draft-eagle3"}, modes)


def test_reported_zero_acceptance_is_real_missing_is_unknown():
    record = {}
    capture_request_timings(record, {"predicted_per_second": 12})
    assert "draft_n" not in record
    capture_request_timings(record, {"draft_n": 10, "draft_n_accepted": 11})
    assert "draft_n" not in record
    capture_request_timings(record, {"draft_n": 10, "draft_n_accepted": 0})
    assert record == {"generation_tok_s": 12, "draft_n": 10, "draft_n_accepted": 0}


def gguf(meta, tensors):
    def text(value):
        raw = value.encode()
        return struct.pack("<Q", len(raw)) + raw

    def scalar(value):
        if isinstance(value, str):
            return struct.pack("<I", 8) + text(value)
        return struct.pack("<II", 4, value)

    return (
        b"GGUF"
        + struct.pack("<IQQ", 3, len(tensors), len(meta))
        + b"".join(text(k) + scalar(v) for k, v in meta.items())
        + b"".join(text(n) + struct.pack("<IQIQ", 1, 1, 0, 0) for n in tensors)
    )


def test_qwen_stub_with_original_block_count_uses_local_tensor_directory():
    meta = {
        "general.architecture": "qwen35moe",
        "qwen35moe.block_count": 41,
        "qwen35moe.nextn_predict_layers": 1,
    }
    stub = adapters.gguf_header(io.BytesIO(gguf(meta, ["blk.40.nextn.weight"])))
    assert speculation.mtp_role(stub) == "detached-head"
    full = adapters.gguf_header(
        io.BytesIO(gguf(meta, ["blk.0.attn_q.weight", "blk.40.nextn.weight"]))
    )
    assert speculation.mtp_role(full) == "built-in"


def test_gemma_e2b_head_does_not_attach_to_e4b():
    e2 = "gemma-4-E2B-it-Q4_0.gguf"
    e4 = "gemma-4-E4B-it-Q4_0.gguf"
    name = "mtp-gemma-4-E2B-it-Q8_0.gguf"
    assert draft_matches([{"name": name}, {"name": e2}, {"name": e4}], name) == [e2]
    head = {
        "general.architecture": "gemma4-assistant",
        "general.name": "Gemma-4-E2B-it",
        "gemma4-assistant.block_count": 4,
        "gemma4-assistant.nextn_predict_layers": 4,
    }
    assert speculation.head_matches_target(
        head, {"general.architecture": "gemma4", "general.name": "gemma-4-E2B-it"}
    )
    assert not speculation.head_matches_target(
        head, {"general.architecture": "gemma4", "general.name": "gemma-4-E4B-it"}
    )


async def test_optional_head_download_keeps_target_identity_and_sha(
    tmp_path, monkeypatch
):
    import hashlib

    import pytest

    from controlplane import jobs as module

    app = create_app(tmp_path / "state")
    jobs = module.Jobs(app.state.manager)
    target = tmp_path / "gemma-4-E2B-it-Q4_0.gguf"
    head = tmp_path / "mtp-gemma-4-E2B-it-Q8_0.gguf"
    target.write_bytes(
        gguf({"general.architecture": "gemma4", "general.name": "gemma-4-E2B-it"}, [])
    )
    head.write_bytes(
        gguf(
            {
                "general.architecture": "gemma4-assistant",
                "general.name": "gemma-4-E2B-it",
                "gemma4-assistant.block_count": 4,
                "gemma4-assistant.nextn_predict_layers": 4,
            },
            [],
        )
    )
    files = [
        {
            "name": path.name,
            "size": path.stat().st_size,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        }
        for path in (target, head)
    ]
    files[1]["role"] = "draft-head"

    async def listing(repo, revision):
        assert (repo, revision) == ("org/gemma", "a" * 40)
        return {"files": files, "capabilities": {}}

    calls = []

    def download(filename, revision, **kwargs):
        assert revision == "a" * 40
        calls.append(filename)
        return str(tmp_path / filename)

    monkeypatch.setattr(jobs, "hf_files", listing)
    monkeypatch.setattr(jobs, "progress", lambda *_a, **_k: None)
    monkeypatch.setattr(module, "hf_hub_download", download)
    try:
        result = await jobs.download(
            "test", "org/gemma", "a" * 40, target.name, draft=head.name
        )
        assert calls == [target.name, head.name]
        assert result["metadata"]["draft_head"]["path"] == str(head)
        assert result["metadata"]["draft_head"]["sha256"] == files[1]["sha256"]
        assert "spec-type" not in result["metadata"]
        files[1]["sha256"] = "0" * 64
        with pytest.raises(ValueError, match="MTP head checksum mismatch"):
            await jobs.download(
                "test", "org/gemma", "a" * 40, target.name, draft=head.name
            )
    finally:
        await app.state.manager.close()


async def test_picker_uses_gguf_headers_for_oddly_named_files(tmp_path, monkeypatch):
    import hashlib
    from types import SimpleNamespace

    import httpx

    from controlplane import jobs as module

    paths = {
        "custom.gguf": gguf(
            {"general.architecture": "gemma4", "general.file_type": 30}, []
        ),
        "vision-projector.gguf": gguf(
            {"general.architecture": "clip", "clip.vision.projector_type": "gemma4"}, []
        ),
        "odd-projector.gguf": b"Could not read header",
    }
    fs = [
        SimpleNamespace(
            rfilename=name,
            size=1024**2,
            lfs=SimpleNamespace(sha256=hashlib.sha256(data).hexdigest()),
        )
        for name, data in paths.items()
    ]
    revision = "a" * 40
    monkeypatch.setattr(
        module,
        "HfApi",
        lambda: SimpleNamespace(
            model_info=lambda *a, **k: SimpleNamespace(sha=revision, siblings=fs)
        ),
    )

    def respond(request):
        assert revision in request.url.path
        assert request.headers["range"] == "bytes=0-65535"
        data = paths[request.url.path.rsplit("/", 1)[-1]]
        return httpx.Response(
            206,
            headers={"content-range": f"bytes 0-{len(data) - 1}/1048576"},
            content=data,
        )

    app = create_app(tmp_path / "state")
    manager = app.state.manager
    await manager.client.aclose()
    manager.client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    try:
        result = await module.Jobs(manager).hf_files("publisher/model")
        inventory = {file["name"]: file for file in result["files"]}
        assert inventory["custom.gguf"]["quantization"] == "IQ4_XS"
        assert inventory["vision-projector.gguf"]["role"] == "projector"
        assert inventory["odd-projector.gguf"]["role"] == "projector-candidate"
        first, second = result["capabilities"]["dependencies"]
        assert (first["status"], first["matched_weights"]) == (
            "header-confirmed",
            ["custom.gguf"],
        )
        assert second["kind"] == "projector-candidate"
    finally:
        await manager.close()


def test_dflash_companions_are_not_primary_weights_or_mtp_heads():
    from controlplane.companions import is_draft_candidate, primary_weights

    drafts = [
        "dflash-fixture-Q4_K_M.gguf",
        "drafts/DFLASH2_fixture-Q8_0.gguf",
    ]
    weights = ["fixture-Q8_0.gguf", "fixture-MTP-Q4_K_M.gguf"]
    assert all(is_draft_candidate(name) for name in drafts)
    assert primary_weights([{"name": name} for name in drafts + weights]) == weights
    assert draft_matches([{"name": name} for name in drafts + weights], drafts[0]) == []
