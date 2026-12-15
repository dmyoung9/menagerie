"""Conservative associations among files in one pinned Hub revision."""

import re
from pathlib import PurePosixPath

_SHARD = re.compile(r"-\d{5}-of-\d{5}$", re.I)
_QUANT = re.compile(
    r"(?:^|[-_.])(?:ud[-_.])?(?:i?q\d+(?:[_-](?:k|\d|nl))?|p?tq\d+_[01]|pq\d+_[01]|mxfp4(?:_moe)?|nvfp4|f8_e4m3|bf16|f(?:p)?16|f32)(?:[_-](?:xxs|xs|xl|s|m|l))?$",
    re.I,
)
_PROJECTOR = re.compile(r"^mmproj(?:[-_.]|$)", re.I)
_AUXILIARY = re.compile(r"^(?:mmproj|imatrix|mtp)(?:[-_.]|$)", re.I)

# llama.cpp llama_ftype values in GGUF general.file_type, not tensor type IDs.
_FILE_TYPES = {
    0: "F32",
    1: "F16",
    2: "Q4_0",
    3: "Q4_1",
    7: "Q8_0",
    8: "Q5_0",
    9: "Q5_1",
    10: "Q2_K",
    11: "Q3_K_S",
    12: "Q3_K_M",
    13: "Q3_K_L",
    14: "Q4_K_S",
    15: "Q4_K_M",
    16: "Q5_K_S",
    17: "Q5_K_M",
    18: "Q6_K",
    19: "IQ2_XXS",
    20: "IQ2_XS",
    21: "Q2_K_S",
    22: "IQ3_XS",
    23: "IQ3_XXS",
    24: "IQ1_S",
    25: "IQ4_NL",
    26: "IQ3_S",
    27: "IQ3_M",
    28: "IQ2_S",
    29: "IQ2_M",
    30: "IQ4_XS",
    31: "IQ1_M",
    32: "BF16",
    36: "TQ1_0",
    37: "TQ2_0",
    38: "MXFP4",
    39: "NVFP4",
    40: "Q1_0",
    41: "Q2_0",
    42: "F8_E4M3",
}
_ALT_PROJECTOR = re.compile(
    r"(?:^|[-_.])(?:mmproj|(?:(?:mm|vision|audio|multimodal)[-_.]?)?projector)(?:[-_.]|$)",
    re.I,
)


def alternate_projector_candidate(name):
    file = PurePosixPath(name)
    return file.suffix.lower() == ".gguf" and (
        bool(_ALT_PROJECTOR.search(file.stem))
        or any(part.lower() in {"mmproj", "projectors"} for part in file.parts[:-1])
    )


def has_projector_header(meta):
    return meta.get("general.architecture") == "clip" and any(
        key.startswith("clip.")
        and key.endswith("projector_type")
        and isinstance(value, str)
        and bool(value.strip())
        for key, value in meta.items()
    )


def file_type(meta):
    value = meta.get("general.file_type")
    return _FILE_TYPES.get(value) if type(value) is int else None


def _variant_directory(file):
    parent = file.parent
    # Some publishers put a generic model.gguf below each quant directory.
    if _QUANT.fullmatch(parent.name):
        parent = parent.parent
    return str(parent)


def inspectable_variant(name):
    file = PurePosixPath(name)
    if (
        file.suffix.lower() != ".gguf"
        or _AUXILIARY.match(file.stem)
        or is_draft_candidate(name)
    ):
        return False
    if alternate_projector_candidate(name):
        return True
    shard = re.search(r"-(\d{5})-of-\d{5}$", file.stem)
    if shard and shard[1] != "00001":
        return False
    suffix = _SHARD.sub("", file.stem)
    return not _QUANT.search(suffix) and not _QUANT.fullmatch(file.parent.name)


_DRAFT = re.compile(
    r"^(?:mtp|dflash2?)(?:[-_.]|$)|(?:^|[-_.])(?:mtp[-_.]only|draft)(?:[-_.]|$)",
    re.I,
)


def is_draft_candidate(name):
    file = PurePosixPath(name)
    return file.suffix.lower() == ".gguf" and bool(_DRAFT.search(file.stem))


def draft_matches(files, name):
    file = PurePosixPath(name)
    if not re.match(r"^mtp[-_.]", file.stem, re.I):
        return []
    identity = _identity(re.sub(r"^mtp[-_.]", "", file.stem, count=1, flags=re.I))
    matches = [
        value
        for value in primary_weights(files)
        if _identity(PurePosixPath(value).stem) == identity
    ]
    same_directory = [
        value for value in matches if PurePosixPath(value).parent == file.parent
    ]
    if same_directory:
        return sorted(same_directory)
    return (
        sorted(matches)
        if len({PurePosixPath(value).parent for value in matches}) == 1
        else []
    )


def is_projector(name):
    file = PurePosixPath(name)
    return file.suffix.lower() == ".gguf" and bool(_PROJECTOR.match(file.stem))


def _identity(stem):
    stem = _SHARD.sub("", stem)
    # A bundled prediction head can follow the packing in a weight filename.
    base = re.sub(r"[-_.]mtp$", "", stem, flags=re.I)
    stem = _QUANT.sub("", base if _QUANT.search(base) else stem)
    return re.sub(r"[-_.]+", "-", stem.casefold()).strip("-")


def primary_weights(files):
    return [
        entry["name"]
        for entry in files
        if PurePosixPath(entry["name"]).suffix.lower() == ".gguf"
        and not _AUXILIARY.match(PurePosixPath(entry["name"]).stem)
        and not is_draft_candidate(entry["name"])
        and entry.get("role")
        not in {"projector", "projector-candidate", "draft-head", "draft-candidate"}
    ]


def projectors(files, *, media_input, preferred=None, header_names=None):
    """Suggest only an unambiguous association, never infer runtime support."""
    weights = {}
    for name in primary_weights(files):
        file = PurePosixPath(name)
        group = (_variant_directory(file), _identity(file.stem))
        weights.setdefault(group, []).append(name)

    header_names = header_names or {}
    labels = {
        group: {
            _identity(header_names[name])
            for name in names
            if name in header_names and header_names[name]
        }
        for group, names in weights.items()
    }
    result = []
    for entry in files:
        has_header = entry.get("role") == "projector"
        if not has_header and not is_projector(entry["name"]):
            continue
        file = PurePosixPath(entry["name"])
        stem = _PROJECTOR.sub("", file.stem, count=1)
        if has_header:
            stem = _ALT_PROJECTOR.sub("-", stem, count=1).strip("-_.")
        identity = _identity(stem)
        matching = [group for group in weights if group[1] == identity]
        local = [group for group in matching if group[0] == str(file.parent)]
        basis = "Matching model filename"
        # A generic mmproj[-model]-F16 is common in single-checkpoint repos.
        # Require real modality evidence beyond the mere presence of that file.
        if identity in {"", "model"}:
            matching = (
                list(weights)
                if (media_input or has_header) and len(weights) == 1
                else []
            )
            local = []
            basis = (
                "Only model alongside a verified projector"
                if has_header
                else "Only model in a repository that advertises media input"
            )
        confirmed_name = (
            _identity(header_names.get(entry["name"], "")) if has_header else ""
        )
        if confirmed_name:
            confirmed_groups = [
                group for group, names in labels.items() if confirmed_name in names
            ]
            if confirmed_groups:
                matching, local = confirmed_groups, []
                basis = "Model name matches in both GGUF headers"
            else:
                # Contradictory header data overrides suggestive filenames.
                matching = [group for group in matching if not labels[group]]
                local = [group for group in local if group in matching]
        picked = local or (matching if len(matching) == 1 else [])
        if picked:
            result.append(
                {
                    "name": entry["name"],
                    "size": entry["size"],
                    "status": "header-confirmed" if has_header else "candidate",
                    "kind": "projector",
                    **(
                        {"modalities": entry["modalities"]}
                        if entry.get("modalities")
                        else {}
                    ),
                    "matched_weights": sorted(
                        name for group in picked for name in weights[group]
                    ),
                    "match_reason": basis,
                    **(
                        {"suggested": True}
                        if preferred
                        and entry["name"].casefold() == preferred.casefold()
                        else {}
                    ),
                }
            )
        else:
            result.append(
                {
                    "name": entry["name"],
                    "size": entry["size"],
                    "status": "header-confirmed" if has_header else "candidate",
                    "kind": "projector",
                    **(
                        {"modalities": entry["modalities"]}
                        if entry.get("modalities")
                        else {}
                    ),
                }
            )
    return result


async def prefix_metadata(client, url, *, partial=False):
    """Request only a small GGUF prefix. Never fall back to full file reads."""
    import asyncio
    import io

    import httpx

    from .adapters import gguf_header

    limit = 64 * 1024
    try:
        async with asyncio.timeout(3):
            async with client.stream(
                "GET",
                url,
                headers={
                    "Range": f"bytes=0-{limit - 1}",
                    "Accept-Encoding": "identity",
                },
                follow_redirects=True,
            ) as response:
                prefix = re.fullmatch(
                    r"bytes 0-(\d+)/(\d+)", response.headers.get("content-range", "")
                )
                if (
                    response.status_code != 206
                    or not prefix
                    or not 0 <= int(prefix[1]) < min(int(prefix[2]), limit)
                ):
                    return {}
                data = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=4096):
                    if len(data) + len(chunk) > limit:
                        return {}
                    data.extend(chunk)
                if len(data) != int(prefix[1]) + 1:
                    return {}
        return gguf_header(io.BytesIO(data), max_bytes=limit, prefix=partial)
    except (TimeoutError, ValueError, OSError, httpx.HTTPError):
        return {}


async def header_modalities(client, url):
    from .adapters import projector_metadata_modalities

    return projector_metadata_modalities(await prefix_metadata(client, url))
