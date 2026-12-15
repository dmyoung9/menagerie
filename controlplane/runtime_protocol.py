"""Small runtime protocol boundary; suppliers and forks are not adapters.

Capabilities describe advertised mechanisms, not successful hardware acceptance.
"""

from dataclasses import dataclass

from . import expert_activity


@dataclass(frozen=True)
class Protocol:
    formats: tuple[str, ...]
    help_args: tuple[str, ...]
    version_args: tuple[str, ...] = ()
    properties_path: str | None = None


PROTOCOLS = {
    "llama.cpp": Protocol(("gguf",), ("--help",), ("--version",), "/props"),
    "vllm": Protocol(("safetensors",), ("serve", "--help=all")),
    "sglang": Protocol(("safetensors",), ("--help",)),
    "custom": Protocol((), ("--help",)),
}


def mechanisms(runtime, flags):
    flags = set(flags)
    llama = runtime["engine"] == "llama.cpp"
    return {
        "fit": llama and "fit" in flags,
        "native_idle_sleep": llama and "sleep-idle-seconds" in flags,
        "router": llama and {"models-preset", "models-autoload", "models-max"} <= flags,
        "expert_activity": (
            llama
            and runtime.get("execution_kind") == "native"
            and expert_activity.OPTION in flags
            and {"models-preset", "models-autoload", "models-max"} <= flags
        ),
        "router_memory": llama and "models-memory-margin" in flags,
        "device_selection": "device" in flags,
        "evidence": "installed executable help; behavior requires launch verification",
    }


def features(runtime, flags):
    """Executable advertisements, never model or hardware certification.

    Absence from help is unknown: builds can expose protocol features without
    corresponding CLI flags. Supplier labels deliberately do not participate.
    """
    flags = set(flags)
    requirements = (
        {
            "image_projector": {"mmproj"},
            "reasoning_budget": {"reasoning-budget"},
            "reasoning_output_format": {"reasoning-format"},
            "template_arguments": {"chat-template-kwargs"},
            "speculative_decoding": {"spec-type"},
            "native_fit": {"fit"},
            "device_selection": {"device"},
            "native_pool": {"models-preset", "models-autoload", "models-max"},
        }
        if runtime["engine"] == "llama.cpp"
        else {
            "reasoning_parser": {"reasoning-parser"},
            "template_arguments": {"default-chat-template-kwargs"},
        }
        if runtime["engine"] == "vllm"
        else {}
    )
    return {
        name: {
            "status": "supported" if required <= flags else "unknown",
            "value": {"mechanism": "cli", "parameters": sorted(required)},
            "evidence": [
                {
                    "source": "runtime",
                    "confidence": "high",
                    "detail": "Installed executable help advertises "
                    + ", ".join("--" + key for key in sorted(required))
                    + "; model compatibility and inference unverified",
                }
            ]
            if required <= flags
            else [],
        }
        for name, required in requirements.items()
    }


def native_idle_sleep(deployment, runtime):
    """Groups keep their atomic supervisor timer; only standalone units delegate."""
    return bool(
        runtime.get("capabilities", {}).get("mechanisms", {}).get("native_idle_sleep")
        and not deployment.get("deployment_set_id")
        and deployment.get("residency") == "on-demand"
        and deployment.get("idle_timeout", 0) > 0
    )


def active_slot_tokens(value):
    """Only counters from active, identifiable llama.cpp generation slots."""
    result = {}
    if not isinstance(value, list):
        return result
    for slot in value:
        if not isinstance(slot, dict) or slot.get("is_processing") is not True:
            continue
        ident, task = slot.get("id"), slot.get("id_task")
        if type(ident) is not int or type(task) is not int or min(ident, task) < 0:
            continue
        progress = slot.get("next_token")
        if isinstance(progress, list):
            progress = progress[0] if len(progress) == 1 else None
        decoded = progress.get("n_decoded") if isinstance(progress, dict) else None
        if type(decoded) is int and 0 <= decoded < 2**53:
            result[ident, task] = decoded
    return result


def slot_token_rate(previous, current, elapsed):
    """A reset, new task or completed slot cannot contribute to the rate."""
    if not 0 < elapsed <= 10:
        return None
    generated = sum(
        now - previous[key]
        for key, now in current.items()
        if key in previous and now > previous[key]
    )
    return generated / elapsed if generated else None


def observation(store, deployment, *, records=None):
    """Operational facts never advance editable configuration revisions."""
    if deployment.get("state") not in {"READY", "DEGRADED", "LOADING"}:
        return None
    try:
        record = (
            store.get("runtime_observation", deployment["id"])
            if records is None
            else records[deployment["id"]]
        )
    except KeyError:
        return None
    return (
        record["facts"]
        if record.get("session_id") == deployment.get("session_id")
        else None
    )


def media_capabilities(architecture, *, resident=True):
    """Read engine-native architecture metadata, not naming conventions."""
    if not isinstance(architecture, dict):
        return {}
    discovered = {}
    for direction in ("input", "output"):
        values = architecture.get(direction + "_modalities")
        if isinstance(values, list):
            for modality in ("image", "audio", "video"):
                # Only the live model can report video. Do not treat an
                # unloaded/loading router row as either proof or denial.
                if direction == "input" and modality == "video" and not resident:
                    continue
                discovered[direction + "_" + modality] = modality in values
            if direction == "input":
                discovered["input_text"] = "text" in values
            if direction == "output":
                discovered["decisions"] = "decisions" in values
                discovered["output_text"] = "text" in values
    return discovered
