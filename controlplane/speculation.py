"""Speculation facts from the selected executable, not a guessed version table."""

import re

EXTERNAL = frozenset(
    {
        "draft-simple",
        "draft-eagle3",
        "draft-dflash",
        "draft-dflash2",
        "draft-dspark",
        "draft-lilicorr",
    }
)
DRAFT_PATHS = ("spec-draft-model", "model-draft")


def advertised_methods(help_text):
    """Only parse the --spec-type option's own metavar, not example commands."""
    header = re.search(r"(?m)^\s*--spec-type[ \t]+([^\n]+)", help_text)
    if not header:
        return []
    values = re.split(
        r"[|,]", re.split(r"\s{2,}", header[1], maxsplit=1)[0].strip(" []")
    )
    if (
        not 1 < len(values) <= 32
        or "none" not in values
        or not all(re.fullmatch(r"[a-z][a-z0-9-]{0,31}", mode) for mode in values)
    ):
        return []
    return list(dict.fromkeys(values))


def validate(config, methods):
    if "spec-type" not in config:
        # Existing engine defaults and raw overrides are not rewritten.
        return []
    value = config["spec-type"]
    if not isinstance(value, str) or not value.strip():
        return ["Choose a valid speculative decoding method"]
    selected = value.split(",")
    if methods and any(mode not in methods for mode in selected):
        return ["The selected executable does not advertise that speculative method"]
    if len(selected) != 1:
        # Combinations are an advanced engine feature. Preserve them as-is.
        return []
    if selected[0] in EXTERNAL and not any(
        isinstance(config.get(path), str) and config[path].strip()
        for path in DRAFT_PATHS
    ):
        return [
            "Select a compatible local draft file for this speculative decoding method"
        ]
    return []


def mtp_role(metadata):
    """Distinguish a complete NextN checkpoint from a head-only GGUF."""
    architecture = metadata.get("general.architecture")
    if not isinstance(architecture, str) or not architecture:
        return None
    n = metadata.get(f"{architecture}.nextn_predict_layers")
    layers = metadata.get(f"{architecture}.block_count")
    if type(n) is not int or type(layers) is not int or not 0 < n <= layers:
        return None
    if n == layers or metadata.get("menagerie.mtp_tensor_layout") == "head-only":
        return "detached-head"
    return "built-in"


def head_matches_target(head, target):
    """Require actual head metadata and a matching target identity when present."""
    if mtp_role(head) != "detached-head":
        return False
    a = target.get("general.architecture")
    b = head.get("general.architecture")
    if not a or b not in {a, f"{a}-assistant", f"{a}-mtp"}:
        return False
    # A file from the same family but a different size is not the same model.
    name = target.get("general.name")
    other = head.get("general.name")
    return (
        isinstance(name, str)
        and isinstance(other, str)
        and name.casefold() == other.casefold()
    )
