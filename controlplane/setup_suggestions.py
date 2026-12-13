"""Read-only, cited setup recommendations. Model cards are untrusted data."""

import json
import math
import re
from collections import OrderedDict
from dataclasses import dataclass

from .model_card_hints import PinnedModelCard

# Keys and bounds are intentionally independent of arbitrary README CLI flags.
LIMITS = {
    "temp": (0, 2),
    "top-p": (0, 1),
    "top-k": (1, 1000),
    "min-p": (0, 1),
    "context": (512, 1048576),
}
ALIASES = {
    "temp": r"temp(?:erature)?",
    "top-p": r"top[-_ ]p",
    "top-k": r"top[-_ ]k",
    "min-p": r"min[-_ ]p",
    "context": r"context (?:size|length)|ctx[-_]size",
}
QUANT = r"\b(?:I?Q[2-8](?:_[A-Z0-9]+){1,4}|F(?:16|32)|BF16)\b"
RECOMMEND = re.compile(
    r"\b(?:recommend\w*|prefer\w*|suggest\w*|works best|default)\b", re.I
)


@dataclass(frozen=True)
class Hint:
    key: str
    value: str | int | float
    quote: str


def _numbers(key, quote):
    pattern = ALIASES[key]
    matches = re.finditer(
        rf"(?i)(?<![\w-])(?:--)?(?:{pattern})(?![\w-])[`*\"]*\s*(?:[:=|]|\bis\b|\bof\b|\bto\b)?\s*[`*]*\s*(\d+(?:[.,]\d+)?)\s*(k\b)?(?!\w|\.\d)",
        quote,
    )
    lo, hi = LIMITS[key]
    for match in matches:
        digits = match[1].replace(",", "") if key == "context" else match[1]
        try:
            value = float(digits)
        except ValueError:
            continue
        if match[2]:
            if key != "context":
                continue
            value *= 1024
        # Context must be a recommendation, not the model's advertised maximum.
        if key == "context" and (not RECOMMEND.search(quote) or not value.is_integer()):
            continue
        if key == "top-k" and not value.is_integer():
            continue
        if math.isfinite(value) and lo <= value <= hi:
            yield int(value) if value.is_integer() else value


def _values(key, line):
    if key in LIMITS:
        return _numbers(key, line)
    if key == "quant" and RECOMMEND.search(line):
        return (m.upper() for m in re.findall(QUANT, line, flags=re.I))
    if key == "engine":
        # A comparison that mentions both engines doesn't name a single choice.
        return (
            k
            for k, pattern in {
                "llama.cpp": r"(?<![\w.])llama\.cpp(?!\w)",
                "prism": r"\bprism(?:\s*ml)?\b",
                "vllm": r"\bvllm\b",
            }.items()
            if re.search(pattern, line, re.I)
            and (k != "llama.cpp" or not re.search(r"\bprism(?:\s*ml)?\b", line, re.I))
        )
    if key == "reasoning" and RECOMMEND.search(line):
        return (
            m.lower()
            for m in re.findall(
                r"\breasoning(?:\s+mode)?\s*[`*]*\s*(?:[:=|]|\bis\b)?\s*[`*]*\s*(auto|on|off|low|medium|high)\b",
                line,
                re.I,
            )
        )
    return ()


KEYS = (*LIMITS, "quant", "engine", "reasoning")


def excerpts(card):
    # Give a small CPU model only actionable lines; no history, hardware IDs,
    # URLs or other context are needed for extraction.
    return [
        line
        for line in card.sample.splitlines()
        if 4 <= len(line) <= 320
        and (
            RECOMMEND.search(line)
            or any(
                re.search(p, line, re.I)
                for p in (
                    *ALIASES.values(),
                    r"\breasoning\b",
                    r"\bllama\.cpp\b",
                    r"\bvllm\b",
                )
            )
        )
    ][:24]


def _supported(line):
    # Reject negative instructions, comparisons/ranges, and unsupported
    # claims rather than treating a mention as a recommendation.
    return not re.search(
        r"\b(?:not|never|avoid|don't|doesn't|unsupported|deprecated|instead of|versus|vs|maximum|max)\b|https?://|\d\s*[-–]\s*\d",
        line,
        re.I,
    )


def extract(card, raw=None):
    """Check generated evidence against exact pinned lines and typed values."""
    lines = excerpts(card)
    verified = {}
    for line in lines:
        if not _supported(line):
            continue
        for key in KEYS:
            if not RECOMMEND.search(line) and key in {
                "context",
                "engine",
                "quant",
                "reasoning",
            }:
                continue
            for value in _values(key, line):
                verified.setdefault(key, {}).setdefault(value, line)
    # Model output selects a source line by position. It cannot expand the
    # deterministic allowlist, override ambiguity, or inject output strings.
    assisted = {}
    if isinstance(raw, str) and len(raw) <= 4000:
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError):
            data = None
        if (
            isinstance(data, dict)
            and set(data) == {"hints"}
            and isinstance(data["hints"], list)
        ):
            for hint in data["hints"][:12]:
                if not isinstance(hint, dict) or set(hint) != {"key", "line"}:
                    continue
                key, index = hint["key"], hint["line"]
                if (
                    not isinstance(key, str)
                    or key not in KEYS
                    or type(index) is not int
                    or not 1 <= index <= len(lines)
                ):
                    continue
                line = lines[index - 1]
                values = set(_values(key, line))
                if (
                    _supported(line)
                    and len(values) == 1
                    and (
                        RECOMMEND.search(line)
                        or key in LIMITS
                        or re.search(
                            r"\b(?:use|run with|works with|preferred)\b", line, re.I
                        )
                    )
                ):
                    value = next(iter(values))
                    assisted.setdefault(key, {}).setdefault(value, line)
    hints = []
    used_model = False
    for key in KEYS:
        direct = verified.get(key, {})
        proposed = assisted.get(key, {})
        choices = direct | proposed
        if len(choices) != 1:
            continue
        value, line = next(iter(choices.items()))
        if value in proposed:
            line = proposed[value]
            used_model = True
        hints.append(Hint(key, value, line))
    return hints, used_model


class SuggestionService:
    def __init__(self, jobs, helper):
        self.jobs = jobs
        self.helper = helper
        self._cache = OrderedDict()

    async def card(self, repo, revision):
        # PinnedModelCard validates the repo and immutable revision before
        # any network lookup, including when called from an installed model.
        PinnedModelCard(repo, revision, "README.md", "")
        key = (repo, revision, self.helper.status())
        if key in self._cache:
            self._cache.move_to_end(key)
            return self._cache[key]
        source = await self.jobs.hf_readme(repo, revision, with_origin=True)
        if source is None:
            return {"method": "rules", "hints": []}
        filename, content = source
        card = PinnedModelCard(repo, revision, filename, content)
        raw = await self.helper.extract(excerpts(card))
        hints, used = extract(card, raw)
        result = {
            "method": "local-model" if used else "rules",
            "hints": [
                {
                    "key": h.key,
                    "value": h.value,
                    "quote": h.quote,
                    "source_url": card.url,
                }
                for h in hints
            ],
        }
        if raw is not None or key[2] != "ready":
            self._cache[key] = result
            while len(self._cache) > 128:
                self._cache.popitem(last=False)
        return result
