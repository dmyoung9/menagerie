"""Conservative associations among files in one pinned Hub revision."""

import re
from pathlib import PurePosixPath

_SHARD = re.compile(r"-\d{5}-of-\d{5}$", re.I)
_QUANT = re.compile(
    r"(?:^|[-_.])(?:ud[-_.])?(?:i?q\d+(?:[_-](?:k|\d|nl))?|pq\d+_[01]|tq\d+_[01]|bf16|f(?:p)?16|f32)(?:[_-](?:xxs|xs|xl|s|m|l))?$",
    re.I,
)
_PROJECTOR = re.compile(r"^mmproj(?:[-_.]|$)", re.I)
_AUXILIARY = re.compile(r"^(?:mmproj|imatrix|mtp)(?:[-_.]|$)", re.I)


def is_projector(name):
    file = PurePosixPath(name)
    return file.suffix.lower() == ".gguf" and bool(_PROJECTOR.match(file.stem))


def _identity(stem):
    stem = _QUANT.sub("", _SHARD.sub("", stem))
    return re.sub(r"[-_.]+", "-", stem.casefold()).strip("-")


def primary_weights(files):
    return [
        entry["name"]
        for entry in files
        if PurePosixPath(entry["name"]).suffix.lower() == ".gguf"
        and not _AUXILIARY.match(PurePosixPath(entry["name"]).stem)
    ]


def projectors(files, *, media_input, preferred=None):
    """Suggest only an unambiguous association, never infer runtime support."""
    weights = {}
    for name in primary_weights(files):
        file = PurePosixPath(name)
        group = (str(file.parent), _identity(file.stem))
        weights.setdefault(group, []).append(name)

    result = []
    for entry in files:
        if not is_projector(entry["name"]):
            continue
        file = PurePosixPath(entry["name"])
        identity = _identity(_PROJECTOR.sub("", file.stem, count=1))
        matching = [group for group in weights if group[1] == identity]
        local = [group for group in matching if group[0] == str(file.parent)]
        basis = "Matching model filename"
        # A generic mmproj[-model]-F16 is common in single-checkpoint repos.
        # Require real modality evidence beyond the mere presence of that file.
        if identity in {"", "model"}:
            matching = list(weights) if media_input and len(weights) == 1 else []
            local = []
            basis = "Only model in a repository that advertises media input"
        picked = local or (matching if len(matching) == 1 else [])
        if picked:
            result.append(
                {
                    "name": entry["name"],
                    "size": entry["size"],
                    "status": "candidate",
                    "kind": "projector",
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
                    "status": "candidate",
                    "kind": "projector",
                }
            )
    return result


async def header_modalities(client, url):
    """Request only a small GGUF prefix. Never fall back to full file reads."""
    import asyncio
    import io

    import httpx

    from .adapters import gguf_header, projector_metadata_modalities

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
                    return []
                data = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=4096):
                    if len(data) + len(chunk) > limit:
                        return []
                    data.extend(chunk)
                if len(data) != int(prefix[1]) + 1:
                    return []
        meta = gguf_header(io.BytesIO(data), max_bytes=limit)
        return projector_metadata_modalities(meta)
    except (TimeoutError, ValueError, OSError, httpx.HTTPError):
        return []
