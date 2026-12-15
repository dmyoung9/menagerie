from controlplane.capabilities import inspect
from controlplane.companions import is_projector, projectors


def files(*names):
    return [{"name": name, "size": 100} for name in names]


def test_matches_shift_with_exact_weight_family_and_ignore_auxiliary_files():
    a = "small/Fox-VL-Q4_K_M-00001-of-00002.gguf"
    a2 = "small/Fox-VL-Q4_K_M-00002-of-00002.gguf"
    b = "large/Fox-Omni-8B-Q8_0.gguf"
    matches = projectors(
        files(
            a,
            a2,
            b,
            "small/mmproj-Fox-VL-F16.gguf",
            "large/mmproj-Fox-Omni-8B-Q8_0.gguf",
            "mmproj-F16.gguf",
            "mtp-Fox-VL.gguf",
            "Not-a-mmproj-Q4_K_M.gguf",
        ),
        media_input=True,
    )
    assert [row.get("matched_weights") for row in matches] == [[a, a2], [b], None]
    assert not is_projector("Not-a-mmproj-Q4_K_M.gguf")


def test_generic_projector_needs_publisher_or_file_evidence_and_one_checkpoint():
    a = "gemma-3-4b-it-Q4_K_M.gguf"
    b = "gemma-3-4b-it-Q8_0.gguf"
    p = "mmproj-model-f16.gguf"
    assert "matched_weights" not in projectors(files(a, b, p), media_input=False)[0]
    assert projectors(files(a, b, p), media_input=True)[0]["matched_weights"] == [a, b]
    assert (
        "matched_weights"
        not in projectors(
            files(a, b, p, "gemma-3-12b-it-Q4_K_M.gguf"), media_input=True
        )[0]
    )


def test_same_named_companion_favors_its_directory_and_otherwise_does_not_guess():
    a = "tuned/Fox-VL-Q4_K_M.gguf"
    b = "stock/Fox-VL-Q8_0.gguf"
    result = projectors(
        files(a, b, "stock/mmproj-Fox-VL-F16.gguf", "mmproj-Fox-VL-Q8_0.gguf"),
        media_input=True,
    )
    assert result[0]["matched_weights"] == [b]
    assert "matched_weights" not in result[1]


def test_processor_and_task_evidence_does_not_guess_other_modalities():
    vl = inspect(
        {
            "processor_config": {"video_processor": {"video_processor_type": "Video"}},
            "pipeline_tag": "image-text-to-text",
        }
    )
    assert vl["input"] == ["text", "image", "video"]
    assert vl["output"] == ["text"]
    assert any(
        "processor_config.json" in entry["detail"]
        for entry in vl["findings"]["input_video"]["evidence"]
    )
    speech = inspect({"pipeline_tag": "automatic-speech-recognition"})
    assert speech["input"] == ["audio"]
    assert speech["output"] == ["text"]
    tts = inspect({"pipeline_tag": "text-to-speech"})
    assert tts["input"] == ["text"]
    assert tts["output"] == ["audio"]
    assert inspect({"pipeline_tag": "any-to-any"})["input"] == ["text"]
    assert inspect({"processor_config": {"feature_extractor": {"foo": True}}})[
        "input"
    ] == ["text"]


async def test_projector_prefix_reads_only_partial_content():
    import struct

    import httpx

    from controlplane.companions import header_modalities

    def word(value):
        return struct.pack("<Q", len(value)) + value

    payload = (
        b"GGUF"
        + struct.pack("<IQQ", 3, 0, 2)
        + word(b"general.architecture")
        + struct.pack("<I", 8)
        + word(b"clip")
        + word(b"clip.has_vision_encoder")
        + struct.pack("<I?", 7, True)
    )

    class Stream(httpx.AsyncByteStream):
        opened = False

        async def __aiter__(self):
            self.opened = True
            yield payload

    ignored = Stream()

    def fake(request):
        assert request.headers["range"] == "bytes=0-65535"
        if request.url.path == "/ignored":
            return httpx.Response(200, stream=ignored)
        return httpx.Response(
            206,
            headers={"content-range": f"bytes 0-{len(payload) - 1}/1000000"},
            content=payload,
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(fake)) as client:
        assert await header_modalities(client, "https://example.test/ignored") == []
        assert not ignored.opened
        assert await header_modalities(client, "https://example.test/partial") == [
            "input_image"
        ]


def test_quant_named_directories_are_not_separate_checkpoints():
    a = "E2B/Q4_K_M/model.gguf"
    b = "E2B/Q8_0/model.gguf"
    files_ = files(a, b, "E2B/mmproj-F16.gguf")
    result = projectors(files_, media_input=True)
    assert result[0]["matched_weights"] == [a, b]
    files_.append({"name": "E4B/Q8_0/model.gguf", "size": 100})
    # Do not infer a match in mixed repositories merely from a generic path.
    assert "matched_weights" not in projectors(files_, media_input=True)[0]


def test_verified_projectors_can_match_header_names_without_similar_filenames():
    from controlplane.manifests import detect_groups

    entries = files("custom.gguf", "nightly.gguf", "images-sidecar.gguf")
    entries[2]["role"] = "projector"
    labels = {
        "custom.gguf": "gemma-4-E2B-it",
        "nightly.gguf": "gemma-4-E4B-it",
        "images-sidecar.gguf": "gemma-4-E2B-it",
    }
    (selected,) = projectors(entries, media_input=False, header_names=labels)
    assert selected["matched_weights"] == ["custom.gguf"]
    assert selected["match_reason"] == "Model name matches in both GGUF headers"
    assert [
        group["name"]
        for group in detect_groups(entries)
        if group["kind"] == "companion"
    ] == ["images-sidecar.gguf"]


def test_mxfp4_moe_is_one_precision_of_same_target_not_another_model():
    variants = [
        "BF16/Qwen3.5-35B-A3B-BF16-00001-of-00002.gguf",
        "Qwen3.5-35B-A3B-MXFP4_MOE.gguf",
        "Qwen3.5-35B-A3B-UD-Q4_K_XL.gguf",
    ]
    result = projectors(files(*variants, "mmproj-F16.gguf"), media_input=True)
    assert result[0]["matched_weights"] == variants


def test_dflash_auxiliary_and_ternary_variant_identity():
    from controlplane.companions import is_draft_candidate, projectors

    assert is_draft_candidate("MTP/dflash-Model-Q8_0.gguf")
    assert not is_draft_candidate("Model-MTP-Q8_0.gguf")
    projector = "mmproj-Ternary-27B-Q8_0.gguf"
    pack = "Ternary-27B-PTQ1_0.gguf"
    model_files = [
        {"name": projector, "size": 100},
        {"name": pack, "size": 100},
        {"name": "MTP/dflash-Ternary-27B-Q8_0.gguf", "size": 100},
    ]
    assert projectors(model_files, media_input=True)[0]["matched_weights"] == [pack]


def test_vision_projector_matches_same_checkpoint_with_and_without_embedded_head():
    weights = ["sample-PTQ1_0-mtp.gguf", "sample-PQ2_0.gguf"]
    files = [{"name": n, "size": 100} for n in [*weights, "other-Q4_0.gguf"]]
    files.append({"name": "sample-mmproj-Q8_0.gguf", "size": 20, "role": "projector"})
    assert projectors(files, media_input=True)[0]["matched_weights"] == sorted(weights)
