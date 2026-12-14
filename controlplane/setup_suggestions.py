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
    "top-k": (0, 1000),
    "min-p": (0, 1),
    "presence-penalty": (-2, 2),
    "repeat-penalty": (0, 10),
    "context": (512, 1048576),
}
ALIASES = {
    "temp": r"temp(?:erature)?",
    "top-p": r"top[-_ ]?p",
    "top-k": r"top[-_ ]?k",
    "min-p": r"min[-_ ]?p",
    "presence-penalty": r"presence[-_ ]penalty",
    "repeat-penalty": r"(?:repeat|repetition)[-_ ]penalty",
    "context": r"context (?:size|length)|ctx[-_]size",
}
QUANT = r"\b(?:PTQ1_0|PQ2_0|I?Q[2-8](?:_[A-Z0-9]+){1,4}|F(?:16|32)|BF16)\b"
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
        rf"(?i)(?<![\w-])(?:--)?(?:{pattern})(?![\w-])[`*\"]*\s*(?:[:=|]|\bis\b|\bof\b|\bto\b)?\s*[`*]*\s*(-?\d+(?:[.,]\d+)?)\s*(k\b)?(?!\w|\.\d)",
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
                r"\breasoning(?:\s+mode)?\s*[`*]*\s*(?:[:=|]|\bis\b)?\s*[`*]*\s*(auto|on|off|low|medium|xhigh|high)\b",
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


# Conditions and examples describe a particular launch, not universal settings.
MODE = re.compile(
    r"\b(?:non[- ]?thinking|thinking mode|reasoning mode|audio output|speech output|"
    r"instruct mode|for (?:thinking|reasoning|coding|math|creative writing|agentic|speech|audio|"
    r"instruct|non[- ]?thinking|vllm|prism|cuda)|"
    r"if|when|depending on|with (?:vllm|prism|cuda)|on (?:cpu|gpu|blackwell|ada)|"
    r"benchmark|training|example|optional|only|varies|"
    r"maximum|native|advertised|up to|hard limit)\b",
    re.I,
)
SAMPLING_ORDER = tuple(key for key in LIMITS if key != "context")
SAMPLING = set(SAMPLING_ORDER)
EXPLICIT_ENGINE = re.compile(r"\b(?:use|run with|works with)\b", re.I)
SAMPLING_SECTION = re.compile(
    r"\b(?:sampling|generation parameters|generation settings)\b", re.I
)
NAMED_SETTING = re.compile(
    r"\b(default|recommended|recommend|prefer|suggest|works best)\b", re.I
)


def card_prose(card):
    """Yield source lines outside fenced blocks, comments and front matter."""
    fence = None
    comment = False
    lines = iter(card.text.splitlines())
    first = next(lines, None)
    if first is None:
        return
    if first.removeprefix("\ufeff").strip() == "---":
        for line in lines:
            if line.strip() == "---":
                break
    else:
        from itertools import chain

        lines = chain((first,), lines)
    for raw_line in lines:
        line = raw_line.strip()
        if fence:
            if re.fullmatch(
                re.escape(fence[0]) + "{" + str(len(fence)) + r",}\s*", line
            ):
                fence = None
            continue
        if comment or "<!--" in line:
            comment = "-->" not in line.rsplit("<!--", 1)[-1]
            continue
        if marker := re.match(r"^(`{3,}|~{3,})(?=\s|[^`~]|$)", line):
            fence = marker[1]
            continue
        yield line


def publisher_settings(card, *, assisted=False):
    """Read the entire card; require unambiguous, applicable original evidence."""
    headings = []
    facts = {}
    scoped = {}
    variant_specific_engine = False
    prev_scope = False
    section_scope = False
    for line in card_prose(card):
        if header := re.match(r"^(#{1,6})\s+(.+)", line):
            depth = len(header[1])
            headings = [(n, h) for n, h in headings if n < depth]
            headings.append((depth, header[2]))
            prev_scope = False
            section_scope = False
            continue
        if re.match(
            r"^(?:[-*>]\s*)*\*{0,2}(?:For |In )?(?:Non[- ]?thinking|Thinking|Instruct|Reasoning|Audio|Speech)(?: mode| output)?\b",
            line,
            re.I,
        ) and MODE.search(line):
            section_scope = True
        if re.match(
            r"^(?:[-*>]\s*)*\*{0,2}(?:General|All modes|Default sampling)\b", line, re.I
        ):
            section_scope = False
        if not 4 <= len(line) <= 320 or not _supported(line):
            continue
        section = " ".join(h for _, h in headings)
        if re.search(r"\b(?:PTQ1_0|PQ2_0)\b", line, re.I):
            # These have fork-specific constraints; don't suggest a single
            # runtime for an unspecified variant.
            variant_specific_engine = True
        # “Non-thinking”/“thinking” frequently appear as table column names;
        # a row from that table must still stay scoped.
        here = bool(
            MODE.search(section)
            or MODE.search(line)
            or section_scope
            or (line.startswith("|") and prev_scope)
        )
        prev_scope = here
        explicit = bool(RECOMMEND.search(line))
        for key in KEYS:
            values = list(_values(key, line))
            if not values:
                continue
            if here:
                if key in SAMPLING or key in {"quant", "engine"}:
                    scoped.setdefault(key, set()).update(values)
                continue
            allowed = (
                explicit
                or (key in SAMPLING and SAMPLING_SECTION.search(section))
                or (assisted and key == "engine" and EXPLICIT_ENGINE.search(line))
                or (
                    assisted
                    and key in SAMPLING
                    and re.search(
                        r"^\s*(?:[-*]\s*)?(?:For local inference,\s*)?use\s+",
                        line,
                        re.I,
                    )
                )
            )
            if key == "engine" and re.search(
                r"\b(?:fork|build|version|release|v[0-9]|b[0-9]{4,})\b", line, re.I
            ):
                # A build constraint cannot be represented by the generic picker.
                continue
            if key == "context" and not NAMED_SETTING.search(line):
                continue
            if allowed:
                for value in values:
                    facts.setdefault(key, {}).setdefault(value, line)
    return {
        key: Hint(key, value, quote)
        for key, choices in facts.items()
        if len(choices) == 1
        for value, quote in choices.items()
        if not scoped.get(key, set()) - {value}
        and not (key == "engine" and variant_specific_engine)
    }


def extract(card, raw=None):
    """Apply verified facts only; never credit a model for repeating the rules."""
    direct = publisher_settings(card)
    if not isinstance(raw, str) or len(raw) > 4000:
        return list(direct.values()), False
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        return list(direct.values()), False
    if (
        not isinstance(data, dict)
        or set(data) != {"hints"}
        or not isinstance(data["hints"], list)
    ):
        return list(direct.values()), False
    lines = excerpts(card)
    admissible = publisher_settings(card, assisted=True)
    used = False
    for claim in data["hints"][:12]:
        if not isinstance(claim, dict) or set(claim) != {"key", "line"}:
            continue
        key, index = claim["key"], claim["line"]
        if (
            not isinstance(key, str)
            or type(index) is not int
            or not 1 <= index <= len(lines)
        ):
            continue
        hint = admissible.get(key)
        if hint and key not in direct and lines[index - 1].strip() == hint.quote:
            direct[key] = hint
            used = True
    return list(direct.values()), used


MODE_LABELS = {
    "thinking": "Thinking",
    "non-thinking": "Non-thinking",
    "text": "Text output",
    "speech": "Speech output",
}
MODE_START = re.compile(
    r"^\s*(?:>\s*|[-*]\s+)*\**(?:(?:For|In)\s+)?"
    r"(non[- ]thinking|thinking|instruct(?: \(or non-thinking\))?) mode\b",
    re.I,
)


def published_profiles(card):
    """Keep publisher sampling values scoped to the mode they describe."""
    profiles = {}
    previous = []
    headings = []
    for line in card_prose(card):
        if header := re.match(r"^(#{1,6})\s+(.+)", line):
            depth = len(header[1])
            headings = [(n, h) for n, h in headings if n < depth]
            headings.append((depth, header[2]))
            previous.clear()
            continue
        if not line:
            continue
        local = " ".join(previous[-3:])
        previous.append(line)
        previous = previous[-3:]
        # A publisher can recommend a tuple, then warn about a different
        # configuration in the next sentence. Ground each candidate in its
        # own clause so a warning cannot invalidate (or supply) a value.
        clauses = re.split(r"(?<=[.)])\s+(?=[A-Z*])", line)
        lead = clauses[0]
        section = " ".join(h for _, h in headings)
        if re.search(
            r"\b(?:training|benchmarks?|examples?|vllm|cuda)\b", section, re.I
        ):
            continue
        pieces = []
        match = MODE_START.match(lead)
        if match and (
            RECOMMEND.search(local)
            or RECOMMEND.search(lead)
            or re.match(r"^[,: ]+use\b", lead[match.end() :], re.I)
            or SAMPLING_SECTION.search(section)
        ):
            mode = "thinking" if match[1].lower() == "thinking" else "non-thinking"
            pieces.append((mode, lead))
        elif not MODE.search(lead) and (
            SAMPLING_SECTION.search(section) or RECOMMEND.search(lead)
        ):
            # Some publishers put each mode under its own heading, then list
            # parameters on separate lines. Never cross a sibling heading.
            parent = next(
                (
                    m
                    for _, name in reversed(headings)
                    if (m := MODE_START.fullmatch(name.strip().rstrip(":*")))
                ),
                None,
            )
            if parent:
                mode = "thinking" if parent[1].lower() == "thinking" else "non-thinking"
                pieces.append((mode, lead))
        if re.search(r"\brecommended sampling\b", lead, re.I):
            for clause in clauses:
                if re.search(r"\bfor text output\b", clause, re.I):
                    pieces.append(("text", clause))
                if re.search(r"\bfor (?:speech|audio) output\b", clause, re.I):
                    pieces.append(("speech", clause))
        for mode, content in pieces:
            if not 4 <= len(content) <= 320 or not _supported(content):
                continue
            values = profiles.setdefault(mode, {})
            for key in SAMPLING_ORDER:
                for value in _values(key, content):
                    values.setdefault(key, {}).setdefault(value, content)
    return [
        {
            "label": MODE_LABELS[mode],
            "hints": [
                {"key": key, "value": value, "quote": quote, "source_url": card.url}
                for key, choices in values.items()
                if len(choices) == 1
                for value, quote in choices.items()
            ],
        }
        for mode, values in profiles.items()
        if any(len(choices) == 1 for choices in values.values())
    ]


def hint_result(card, hints, used=False):
    result = {
        "method": "local-model" if used else "rules",
        "hints": [
            {"key": h.key, "value": h.value, "quote": h.quote, "source_url": card.url}
            for h in hints
        ],
    }
    if profiles := published_profiles(card):
        result["profiles"] = profiles
    return result


class SuggestionService:
    def __init__(self, jobs, helper):
        self.jobs = jobs
        self.helper = helper
        self._cache = OrderedDict()

    async def card(self, repo, revision):
        PinnedModelCard(repo, revision, "README.md", "")
        key = (repo, revision, self.helper.status())
        if key in self._cache:
            self._cache.move_to_end(key)
            return self._cache[key]
        source = await self.jobs.hf_readme(repo, revision, with_origin=True)
        if source is None:
            return {"method": "rules", "hints": []}
        card = PinnedModelCard(repo, revision, *source)
        # Independently scan the full pinned card. Only run the existing
        # optional helper when it can add an independently checked fact.
        base = publisher_settings(card)
        extra_keys = publisher_settings(card, assisted=True).keys() - base.keys()
        raw = await self.helper.extract(excerpts(card)) if extra_keys else ""
        hints, used = extract(card, raw) if raw else (list(base.values()), False)
        result = hint_result(card, hints, used)
        if raw is not None or key[2] != "ready":
            self._cache[key] = result
            while len(self._cache) > 128:
                self._cache.popitem(last=False)
        return result
