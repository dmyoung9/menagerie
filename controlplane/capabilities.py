"""Evidence-based model hints, separate from deployment capability declarations."""

import math
import re
from copy import deepcopy

from .schema import Capability


def finding(value=None, *, source=None, detail="", confidence="medium", status=None):
    return Capability(
        status=status or ("supported" if value is not None else "unknown"),
        value=value,
        evidence=[{"source": source, "detail": detail, "confidence": confidence}]
        if source
        else [],
    ).model_dump(exclude_none=True)


def template_text(metadata):
    """Only inspect actual template strings, never repr() of untrusted metadata."""
    tokenizer = metadata.get("tokenizer_config")
    tokenizer = tokenizer if isinstance(tokenizer, dict) else {}
    raw = (
        metadata.get("tokenizer.chat_template")
        or metadata.get("chat_template")
        or tokenizer.get("chat_template", "")
    )
    if isinstance(raw, str):
        return raw
    if isinstance(raw, list):
        return "\n".join(
            entry["template"]
            for entry in raw
            if isinstance(entry, dict) and isinstance(entry.get("template"), str)
        )
    return ""


# Official publisher facts, not a name pattern. The model card describes
# checkpoint potential; only a configured runtime can confirm effective I/O.
LFM3_PUBLISHER = {
    "liquidai/lfm3-vl-2b": (("image", "video"), (), False),
    "liquidai/lfm3-omni-2b": (("image", "video", "audio"), ("audio",), False),
    "liquidai/lfm3-audio-2b": (("audio",), ("audio",), False),
    "liquidai/d1-2b": (("image", "video"), (), True),
    "liquidai/d1-omni-2b": (("image", "video", "audio"), (), True),
}


def publisher_capabilities(repo):
    name = repo.casefold().removesuffix("-gguf")
    model = LFM3_PUBLISHER.get(name)
    if model is None:
        return {}
    inputs, outputs, decision = model
    known = {f"input_{item}": True for item in inputs} | {
        f"output_{item}": True for item in outputs
    }
    if decision:
        known["decisions"] = True
    return {
        key: finding(
            value,
            source="artifact",
            detail="Liquid AI model family documentation; runtime not verified",
        )
        for key, value in known.items()
    }


# Hub task names describe the publisher's advertised I/O, not the supplied
# files or installed engine. Broad tasks deliberately don't guess the media.
HUB_TASK_IO = {
    "image-text-to-text": (("text", "image"), ("text",)),
    "image-to-text": (("image",), ("text",)),
    "video-text-to-text": (("text", "video"), ("text",)),
    "video-to-text": (("video",), ("text",)),
    "automatic-speech-recognition": (("audio",), ("text",)),
    "text-to-speech": (("text",), ("audio",)),
    "text-to-audio": (("text",), ("audio",)),
    "text-to-image": (("text",), ("image",)),
    "text-to-video": (("text",), ("video",)),
}


def hub_task_io(task):
    return HUB_TASK_IO.get(task, ((), ())) if isinstance(task, str) else ((), ())


def processor_inputs(metadata):
    """Inspect processor declarations without instantiating remote code."""
    keys = (
        ("image", "image_processor", "image_processor_type"),
        ("video", "video_processor", "video_processor_type"),
        ("audio", "audio_processor", "audio_processor_type"),
    )
    for file in (
        "processor_config",
        "preprocessor_config",
        "video_preprocessor_config",
    ):
        config = metadata.get(file)
        if not isinstance(config, dict):
            continue
        for mode, nested, type_key in keys:
            preprocessor = config.get(nested)
            class_name = config.get(type_key)
            if (
                isinstance(preprocessor, dict)
                and preprocessor
                or (isinstance(class_name, str) and class_name.strip())
            ):
                yield mode, f"{file}.json declares a {mode} processor"
        # Common audio feature extractors declare their sampling rate.
        feature = config.get("feature_extractor", config)
        if isinstance(feature, dict) and (
            type(feature.get("sampling_rate")) is int
            and feature["sampling_rate"] > 0
            and isinstance(feature.get("feature_extractor_type"), str)
            and feature["feature_extractor_type"]
        ):
            yield "audio", f"{file}.json declares a sampled-audio feature extractor"


def structured(metadata):
    """Conservative model findings. No model-name heuristics or absence-as-denial."""
    template = re.sub(r"{#.*?#}", "", template_text(metadata), flags=re.DOTALL)
    expressions = "\n".join(
        re.findall(r"{[{%]-?(.*?)-?[%}]}", template, flags=re.DOTALL)
    )
    toggle = bool(re.search(r"\benable_thinking\b", expressions))
    levels = sorted(
        set(
            re.findall(
                r"""reasoning_effort\s*==\s*['"]([\w.-]{1,64})['"]|['"]([\w.-]{1,64})['"]\s*==\s*reasoning_effort""",
                expressions,
            )
        )
    )
    levels = sorted({a or b for a, b in levels})
    markers = bool(re.search(r"<think>|<\|(?:think|analysis)\|>", template))
    evidence = dict(
        source="tokenizer", detail="Inspected chat template; not an inference test"
    )
    findings = {
        key: finding()
        for key in (
            "reasoning",
            "reasoning_control",
            "reasoning_mechanism",
            "reasoning_output",
            "reasoning_budget",
            "client_compatibility",
            "tools",
            "decisions",
            "input_image",
            "input_audio",
            "input_video",
            "output_image",
            "output_audio",
            "output_video",
        )
    }
    if toggle or levels or markers:
        findings["reasoning"] = finding(True, **evidence)
    if toggle or levels:
        findings["reasoning_control"] = finding(
            {
                "type": "custom"
                if toggle and levels
                else "toggle"
                if toggle
                else "effort-levels",
                "levels": levels,
            },
            **evidence,
        )
        findings["reasoning_mechanism"] = finding("template-argument", **evidence)
    # A multimodal branch in executable template syntax is evidence, unlike
    # incidental mention of an image in the template's prose or comments.
    for modality in ("image", "audio", "video"):
        item_type = rf"(?:input_)?{modality}(?:_url)?"
        if re.search(
            rf"""(?:type['"\]]*\s*==\s*['"]{item_type}['"]|['"]{item_type}['"]\s*==\s*[^\n]*\btype\b)""",
            expressions,
        ):
            findings["input_" + modality] = finding(
                True,
                source="tokenizer",
                detail=f"Chat template branches on {modality} input",
            )
    # A marker proves a template format, not that generated reasoning is separated.
    if re.search(r"\btools\b", template):
        findings["tools"] = finding(True, **evidence)
    config = metadata.get("config")
    config = config if isinstance(config, dict) else {}
    for name, modality in (("vision", "image"), ("audio", "audio"), ("video", "video")):
        if isinstance(
            config.get(name + "_config", metadata.get(name + "_config")), dict
        ):
            findings["input_" + modality] = finding(
                True, source="artifact", detail=name + "_config"
            )
    for modality, detail in processor_inputs(metadata):
        key = "input_" + modality
        observed = findings[key]
        detected = finding(True, source="artifact", detail=detail)
        if observed["status"] == "unknown":
            findings[key] = detected
        else:
            observed["evidence"].extend(detected["evidence"])
    task = metadata.get("pipeline_tag")
    task_inputs, task_outputs = hub_task_io(task)
    for direction, modalities in (("input", task_inputs), ("output", task_outputs)):
        for modality in modalities:
            if modality == "text":
                continue
            key = f"{direction}_{modality}"
            published = finding(
                True,
                source="artifact",
                confidence="low",
                detail=f"Hugging Face task: {task}; runtime not verified",
            )
            if findings[key]["status"] == "unknown":
                findings[key] = published
            else:
                findings[key]["evidence"].extend(published["evidence"])
    arch = metadata.get("general.architecture")
    native_decision = (
        metadata.get(f"{arch}.decision.type") if isinstance(arch, str) else None
    )
    if isinstance(native_decision, str) and native_decision not in {"", "none"}:
        findings["decisions"] = finding(
            native_decision, source="artifact", detail="GGUF native decision type"
        )
    projector = metadata.get("projector")
    if isinstance(projector, dict) and isinstance(projector.get("modalities"), list):
        for key in projector["modalities"]:
            if key in {"input_image", "input_audio", "output_audio"}:
                findings[key] = finding(
                    True,
                    source="artifact",
                    detail="Downloaded projector GGUF metadata; runtime not verified",
                )
    upstream = metadata.get("discovery")
    upstream = upstream if isinstance(upstream, dict) else {}
    # Retain collected structured publisher evidence, including disagreement.
    published_findings = upstream.get("findings", {})
    for key, value in (
        published_findings.items() if isinstance(published_findings, dict) else []
    ):
        if key not in findings or not isinstance(value, dict):
            continue
        try:
            published = Capability.model_validate(value).model_dump(exclude_none=True)
        except ValueError:
            continue
        current = findings[key]
        if current["status"] == "unknown" and not current["evidence"]:
            findings[key] = published
        else:
            current["evidence"] += [
                e for e in published["evidence"] if e not in current["evidence"]
            ]
            if published["status"] not in {"unknown", current["status"]}:
                current["status"] = "unknown"
                current["conflicting"] = True
    return findings


def recommendations(metadata, schema=None):
    """Published generation config is optional advice, not a runtime default."""
    published = metadata.get("generation_config")
    if not isinstance(published, dict):
        upstream = metadata.get("discovery", {})
        entries = (
            upstream.get("recommendations", []) if isinstance(upstream, dict) else []
        )
        published = (
            {
                entry["parameter"]: entry["value"]
                for entry in entries
                if isinstance(entry, dict)
                and isinstance(entry.get("parameter"), str)
                and type(entry.get("value")) in (int, float)
            }
            if isinstance(entries, list)
            else {}
        )
    mapping = {
        "temperature": "temp",
        "top_p": "top-p",
        "top_k": "top-k",
        "min_p": "min-p",
        "repetition_penalty": "repeat-penalty",
    }
    result = []
    for source_key, key in mapping.items():
        value = published.get(source_key, published.get(key))
        if type(value) not in (float, int) or not math.isfinite(value):
            continue
        field = (schema or {}).get(key)
        compatible = None if schema is None else bool(field)
        if field:
            compatible = field.get("min", float("-inf")) <= value <= field.get(
                "max", float("inf")
            ) and (field.get("type") != "integer" or type(value) is int)
        result.append(
            {
                "parameter": key,
                "value": value,
                "compatible": compatible,
                "source": "artifact",
                "detail": "Published generation_config.json: " + source_key,
            }
        )
    return result


def effective(
    artifact,
    runtime,
    profile,
    *,
    template=None,
    template_source="tokenizer",
    observation=None,
):
    """Resolve model and deployment evidence without mutating configuration."""
    metadata = dict(artifact.get("metadata", {}))
    model = structured(metadata)
    deployed = deepcopy(model)
    if template is not None:
        selected = structured({"chat_template": template})
        for key in (
            "reasoning",
            "reasoning_control",
            "reasoning_mechanism",
            "reasoning_output",
            "reasoning_budget",
            "tools",
        ):
            deployed[key] = selected[key]
            if not deployed[key]["evidence"]:
                deployed[key]["evidence"] = [
                    {
                        "source": template_source,
                        "confidence": "low",
                        "detail": "No evidence for this capability in the selected template",
                    }
                ]
            for evidence in deployed[key]["evidence"]:
                evidence["source"] = template_source
                evidence["detail"] = (
                    "Selected deployment template: " + evidence["detail"]
                )
    warnings = []
    flags = set(runtime.get("capabilities", {}).get("flags", []))
    for key, entry in deployed.items():
        if entry["status"] == "supported":
            entry["status"] = "unknown"
            entry["evidence"].append(
                {
                    "source": "runtime",
                    "confidence": "low",
                    "detail": "Model evidence detected; effective support on the selected executable is not yet observed",
                }
            )
    # llama.cpp GGUF media support requires its companion projector. Other engines have their own
    # artifact/lifecycle semantics; do not impose llama's requirement on them.
    if runtime.get("engine") == "llama.cpp":
        projector = profile.get("config", {}).get("mmproj")
        media = ("input_image", "input_audio", "input_video", "output_audio")
        applicable = [key for key in media if model[key]["status"] == "supported"]
        for key in applicable:
            entry = deployed[key]
            if not projector:
                entry["status"] = "unsupported"
                entry.pop("value", None)
            entry["evidence"].append(
                {
                    "source": "runtime",
                    "confidence": "high" if not projector else "low",
                    "detail": "Select a compatible multimodal projector"
                    if not projector
                    else "Projector configured; "
                    + (
                        "--mmproj advertised"
                        if "mmproj" in flags
                        else "--mmproj support unknown"
                    )
                    + "; inference not verified",
                }
            )
        if applicable and not projector:
            warnings.append(
                "The model advertises media support but no projector is selected. A compatible projector is required."
            )
    if observation:
        for key, value in observation.get("capabilities", {}).items():
            if key in deployed and type(value) is bool:
                previous = deployed[key]
                conflicting = previous.get("conflicting", False) or (
                    previous["status"] != "unknown"
                    and (previous["status"] == "supported") != value
                )
                deployed[key] = {
                    "status": "supported" if value else "unsupported",
                    "value": value,
                    "conflicting": conflicting,
                    "evidence": previous["evidence"]
                    + [
                        {
                            "source": "runtime",
                            "confidence": "high",
                            "detail": "Current session runtime reports "
                            + key
                            + "="
                            + str(value).lower(),
                        }
                    ],
                }
                if conflicting:
                    warnings.append(
                        key
                        + ": current runtime observation conflicts with earlier evidence"
                    )
    declared = profile.get("catalog", {}).get("model", {}).get("capabilities", {})
    for key in deployed:
        if key == "reasoning" and "reasoning" in declared:
            value = declared["reasoning"]
            value = value.get("supported") if isinstance(value, dict) else value
        elif key.startswith(("input_", "output_")):
            direction, modality = key.split("_", 1)
            if direction not in declared:
                continue
            value = modality in declared[direction]
        else:
            continue
        if type(value) is bool:
            deployed[key]["evidence"].append(
                {
                    "source": "user",
                    "confidence": "low",
                    "detail": "Client declaration: "
                    + str(value).lower()
                    + "; not runtime verification",
                }
            )
            if (
                deployed[key]["status"] != "unknown"
                and (deployed[key]["status"] == "supported") != value
            ):
                deployed[key]["conflicting"] = True
                warnings.append(
                    key
                    + ": client declaration conflicts with detected deployment support"
                )
    from .adapters import option_schema

    # These flags identify video setup options, not proof that the decoder
    # was compiled or that the selected projector works.
    video = model["input_video"]
    video_setup = (
        runtime.get("engine") == "llama.cpp"
        and {"mmproj", "video-fps"} <= flags
        and (
            (
                video["status"] == "supported"
                and any(
                    item["confidence"] in {"medium", "high"}
                    for item in video["evidence"]
                )
            )
            or (observation or {}).get("capabilities", {}).get("input_video") is True
        )
    )
    return {
        "video_setup": video_setup,
        "model": model,
        "effective": deployed,
        "warnings": warnings,
        "recommendations": recommendations(metadata, option_schema(runtime)),
    }


def inspect(metadata):
    config = metadata.get("config")
    config = config if isinstance(config, dict) else {}
    template = template_text(metadata)
    evidence = []
    inputs = ["text"]
    for modality in ("vision", "audio", "video"):
        if config.get(modality + "_config") or metadata.get(modality + "_config"):
            inputs.append("image" if modality == "vision" else modality)
            evidence.append(f"{modality}_config")
    toggle = bool(re.search(r"\benable_thinking\b", template))
    effort = sorted(
        set(
            re.findall(
                r"""reasoning_effort\s*==\s*['"]([a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})['"]""",
                template,
            )
            + re.findall(
                r"""['"]([a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})['"]\s*==\s*reasoning_effort""",
                template,
            )
        )
    )
    reasoning = (
        toggle
        or bool(effort)
        or bool(re.search(r"<think>|<\|(?:think|analysis)\|>", template))
    )
    if reasoning:
        evidence.append(
            "chat template reasoning markers"
            if not toggle
            else "chat template enable_thinking control"
        )
    if effort:
        evidence.append("chat template reasoning_effort levels: " + ", ".join(effort))
    tools = bool(re.search(r"\btools\b", template))
    if tools:
        evidence.append("chat template tools variable")
    upstream = metadata.get("discovery", {})
    upstream = upstream if isinstance(upstream, dict) else {}
    detected = structured(metadata)
    media = ("image", "audio", "video")
    inputs += [
        name for name in media if detected["input_" + name]["status"] == "supported"
    ]
    task_inputs, task_outputs = hub_task_io(metadata.get("pipeline_tag"))
    if task_inputs and "text" not in task_inputs and not template:
        inputs = [mode for mode in inputs if mode != "text"]
    outputs = (
        []
        if detected["decisions"]["status"] == "supported"
        else list(task_outputs or ("text",))
    )
    outputs += [
        name for name in media if detected["output_" + name]["status"] == "supported"
    ]
    return {
        "input": list(dict.fromkeys(inputs + upstream.get("input", []))),
        "output": list(dict.fromkeys(outputs)),
        "decision_model": detected["decisions"]["status"] == "supported",
        "tools": tools or upstream.get("tools", False),
        "reasoning": reasoning or upstream.get("reasoning", False),
        "thinking_toggle": toggle or upstream.get("thinking_toggle", False),
        "reasoning_effort": sorted(set(effort + upstream.get("reasoning_effort", []))),
        "evidence": evidence + upstream.get("evidence", []),
        "dependencies": upstream.get("dependencies", []),
        "note": "Detected model hints, not proof of engine support. Confirm before advertising to clients.",
        "findings": detected,
        "recommendations": recommendations(metadata),
    }
