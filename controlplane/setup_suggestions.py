"""Read-only, cited setup recommendations. Model cards are untrusted data."""

import asyncio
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


def excerpts(card, candidates=None):
    # Give a small CPU model only actionable lines; no history, hardware IDs,
    # URLs or other context are needed for extraction.
    # Prioritize unresolved evidence from anywhere in the pinned document.
    # The indices seen by the model must refer to exactly this bounded list.
    lines = []
    remaining = 2600
    for line in candidates if candidates is not None else card_prose(card):
        if not 4 <= len(line) <= 320 or not _supported(line):
            continue
        if candidates is None and not any(list(_values(k, line)) for k in KEYS):
            continue
        size = len(line.encode())
        if size <= remaining:
            lines.append(line)
            remaining -= size
        if len(lines) == 24:
            break
    return lines


def _supported(line):
    # Reject negative instructions, comparisons/ranges, and unsupported
    # claims rather than treating a mention as a recommendation.
    return not re.search(
        r"\b(?:not|never|avoid|don't|doesn't|unsupported|deprecated|instead of|versus|vs|maximum|max)\b|https?://|\d\s*[-–]\s*\d",
        line,
        re.I,
    )


# Conditions and examples describe a particular launch, not universal settings.
_INLINE_MARKUP = str.maketrans("", "", "`*")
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


def card_prose(card, *, preserve_lines=False):
    """Yield source lines outside fenced blocks, comments and front matter."""
    fence = None
    comment = False
    lines = iter(card.text.splitlines(keepends=preserve_lines))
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
            if preserve_lines:
                yield ""
            continue
        if marker := re.match(r"^(`{3,}|~{3,})(?=\s|[^`~]|$)", line):
            fence = marker[1]
            if preserve_lines:
                yield ""
            continue
        yield raw_line if preserve_lines else line


def publisher_settings(card, *, assisted=False, review=False):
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
        # A training setting is not a competing deployment recipe.
        if re.search(
            r"\b(?:training|benchmarks?|examples?|evaluation)\b", section, re.I
        ):
            continue
        if re.search(r"\b(?:PTQ1_0|PQ2_0)\b", line, re.I):
            # These have fork-specific constraints; don't suggest a single
            # runtime for an unspecified variant.
            variant_specific_engine = True
        # “Non-thinking”/“thinking” frequently appear as table column names;
        # a row from that table must still stay scoped.
        here = bool(
            MODE.search(section)
            or MODE.search(line.translate(_INLINE_MARKUP))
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
                or (review and key in SAMPLING)
                or (
                    key in SAMPLING
                    and (
                        SAMPLING_SECTION.search(section)
                        or re.match(
                            r"^(?:[-*>]\s*)*sampling (?:parameters|settings)\s*:",
                            line,
                            re.I,
                        )
                    )
                )
                or (assisted and key == "engine" and EXPLICIT_ENGINE.search(line))
                or (
                    assisted
                    and key in SAMPLING
                    and re.search(
                        r"^\s*(?:[-*]\s*)?(?:For local inference,\s*)?(?:use|try|start with|set|we use|we found|our preferred|good results with)\s+",
                        line,
                        re.I,
                    )
                )
            )
            if key == "engine" and re.search(
                r"\b(?:fork|build|version|release|v[0-9]|b[0-9]{4,}|such as|sglang|ktransformers)\b",
                line,
                re.I,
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


def selected_evidence(raw, lines, candidates):
    """The helper can select citations, but it cannot supply their values."""
    if not isinstance(raw, str) or len(raw) > 4000:
        return {}
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        return {}
    if (
        not isinstance(data, dict)
        or set(data) != {"hints"}
        or not isinstance(data["hints"], list)
    ):
        return {}
    selected = {}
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
        hint = candidates.get(key)
        if hint and lines[index - 1].strip() == hint.quote:
            selected[key] = hint
    return selected


def extract(card, raw=None):
    direct = publisher_settings(card)
    candidates = publisher_settings(card, assisted=True)
    extra = selected_evidence(
        raw, excerpts(card), {k: h for k, h in candidates.items() if k not in direct}
    )
    return list((direct | extra).values()), bool(extra)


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
    recipe_list = False
    headings = []
    for line in card_prose(card):
        if header := re.match(r"^(#{1,6})\s+(.+)", line):
            depth = len(header[1])
            headings = [(n, h) for n, h in headings if n < depth]
            headings.append((depth, header[2]))
            recipe_list = False
            continue
        if not line:
            recipe_list = False
            continue
        # A publisher can recommend a tuple, then warn about a different
        # configuration in the next sentence. Ground each candidate in its
        # own clause so a warning cannot invalidate (or supply) a value.
        clauses = re.split(r"(?<!e\.g\.)(?<=[.)])\s+(?=[A-Z*])", line)
        lead = clauses[0]
        section = " ".join(h for _, h in headings)
        if re.search(
            r"\b(?:training|benchmarks?|examples?|vllm|cuda)\b", section, re.I
        ):
            continue
        pieces = []
        match = MODE_START.match(lead)
        if not match:
            recipe_list = bool(
                RECOMMEND.search(lead)
                and (SAMPLING_SECTION.search(lead) or lead.endswith(":"))
            )
        if match and (
            recipe_list
            or RECOMMEND.search(lead)
            or re.match(r"^[,: ]+use\b", lead[match.end() :], re.I)
            or SAMPLING_SECTION.search(section)
        ):
            mode = "thinking" if match[1].lower() == "thinking" else "non-thinking"
            task = re.match(
                r"\s+for ([a-z][a-z -]{0,42}) tasks?\b", lead[match.end() :], re.I
            )
            label = MODE_LABELS[mode]
            if task:
                label += " · " + task[1].lower()
            pieces.append((label, lead))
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
                pieces.append((MODE_LABELS[mode], lead))
        if re.search(r"\brecommended sampling\b", lead, re.I):
            for clause in clauses:
                if re.search(r"\bfor text output\b", clause, re.I):
                    pieces.append((MODE_LABELS["text"], clause))
                if re.search(r"\bfor (?:speech|audio) output\b", clause, re.I):
                    pieces.append((MODE_LABELS["speech"], clause))
        for mode, content in pieces:
            if not 4 <= len(content) <= 320 or not _supported(content):
                continue
            values = profiles.setdefault(mode, {})
            for key in SAMPLING_ORDER:
                for value in _values(key, content):
                    values.setdefault(key, {}).setdefault(value, content)
    return [
        {
            "label": mode,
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


def publisher_guidance(card):
    """Separate opt-in limits and client declarations from automatic settings."""
    facts = {}
    unsupported = set()
    previous = ""
    ignored_depth = None
    for raw in card_prose(card, preserve_lines=True):
        line = raw.strip()
        if heading := re.match(r"^(#{1,6})\s+(.+)", line):
            depth = len(heading[1])
            if ignored_depth is None or depth <= ignored_depth:
                ignored_depth = (
                    depth
                    if re.search(
                        r"\b(?:examples?|benchmarks?|training|evaluation)\b",
                        heading[2],
                        re.I,
                    )
                    else None
                )
        if ignored_depth or not line or len(line) > 480 or line.startswith("#"):
            previous = ""
            continue
        # Keep original line breaks for citations; never read fenced examples.
        pair = (
            (previous + raw).strip()
            if previous and re.search(r"\bcontext\b", previous, re.I)
            else line
        )
        previous = raw

        def offer(key, value, quote=line):
            facts.setdefault(key, {}).setdefault(value, quote)

        clean = line.translate(_INLINE_MARKUP)
        # Keep approximate limits and inequalities as written. In particular,
        # "below 0.1" is not an instruction to set temperature to 0.1.
        if _supported(clean):
            if bound := re.search(
                r"\btemperature (below|under|less than) ([01](?:\.\d+)?)\b", clean, re.I
            ):
                offer("temperature_bound", bound[2])
            if approx := re.search(
                r"\b(?:context (?:length|window):\s*|supports (?:a )?)(\d{1,4}k)\s+(?:tokens|context window)\b",
                clean,
                re.I,
            ):
                offer("approx_context", approx[1].upper())
            if options := re.search(
                r"\breasoning effort\s*\(((?:low|medium|high|xhigh|max)(?:,\s*(?:low|medium|high|xhigh|max))+)\)",
                clean.lower(),
            ):
                offer("effort_options", options[1])
            if re.search(
                r"\b(?:analyze images|takes text, images, and video as input)\b",
                clean,
                re.I,
            ):
                offer("vision", "Image input")
        # A publisher may state the default in prose instead of a table.
        if effort := re.search(
            r"\buses (low|medium|high|xhigh|max) reasoning effort by default(?: \([^)]{1,60}\))?;\s*use (low|medium|high|xhigh|max) for\b",
            clean.lower(),
        ):
            if _supported(clean[: effort.end()]):
                offer("efforts", f"{effort[1]},{effort[2]}")
        unsupported.update(
            re.findall(
                r"\b(low|medium|high|xhigh|max)\s+reasoning effort is (?:not supported|unsupported)",
                clean.lower(),
            )
        )
        if re.match(r"^\|?\s*reasoning efforts?\s*[:|]", clean, re.I) and _supported(
            line
        ):
            levels = re.findall(r"\b(low|medium|high|xhigh|max)\b", clean.lower())
            default = re.search(
                r"\b(low|medium|high|xhigh|max)\s*\(default\b", clean.lower()
            )
            if default and levels:
                offer("efforts", ",".join(dict.fromkeys([default[1], *levels])))
        if not re.search(
            r"\b(?:not|never|avoid|example|benchmark|training)\b", clean, re.I
        ):
            if re.search(
                r"\b(?:thinks by default|thinking (?:mode )?is (?:enabled )?by default|thinking mode by default)\b",
                clean,
                re.I,
            ):
                offer("mode", "Thinking")
            if re.search(
                r"\b(?:supports? (?:tools?|tool calling)|native (?:capabilities for )?function calling|(?:server|inference|deployment)[,:] (?:function|tool) calling|tool calling (?:is )?(?:available|supported|enabled))\b",
                clean,
                re.I,
            ):
                offer("tools", "Tool calling")
            if re.search(r"\bimage input\b", clean, re.I) and re.search(
                r"\b(?:mmproj|projector)\b", clean, re.I
            ):
                offer("image", "Image input with projector")
            if match := re.search(
                r"(?:-n|--n-predict|max[_ -](?:new|output)[_ -]tokens)\s*[:= ]+\s*(\d+)\b\s+(?:leaves room|allows room|is recommended)",
                clean,
                re.I,
            ):
                if 0 < int(match[1]) <= 1048576:
                    offer("output", int(match[1]))
            if general := re.search(
                r"\brecommend (?:using )?an output length of (\d{1,3}(?:,\d{3})+|\d{1,7}) tokens for most (?:queries|requests)\b",
                clean,
                re.I,
            ):
                output = int(general[1].replace(",", ""))
                if 0 < output <= 1048576:
                    offer("output", output)
        if re.search(r"\b(?:not|never|avoid|example|benchmark|training)\b", pair, re.I):
            continue
        if match := re.search(
            r"\bcontext(?: length| size| window)?[, :|]*\s*(?:up\s+to\s+)?(\d{4,7})\b(?![.,]\d|[Kk])",
            pair,
            re.I,
        ):
            if 512 <= int(match[1]) <= 1048576 and re.search(
                r"\b(?:up\s+to|maximum|max|limit|supports?|context (?:window|length))\b",
                pair,
                re.I,
            ):
                offer("ceiling", int(match[1]), pair)
    for key, choices in facts.items():
        if len(choices) != 1:
            continue
        if {
            "approx_context": "ceiling",
            "effort_options": "efforts",
            "vision": "image",
        }.get(key) in facts:
            continue
        value, quote = next(iter(choices.items()))
        if key == "effort_options":
            value = ", ".join(
                level for level in re.split(r",\s*", value) if level not in unsupported
            )
            if not value:
                continue
        if key == "efforts":
            levels = value.split(",")
            if levels[0] in unsupported:
                continue
            value = ",".join(v for v in levels if v not in unsupported)
        yield {"key": key, "value": value, "quote": quote, "source_url": card.url}


def cited(card, hints):
    return [
        {"key": h.key, "value": h.value, "quote": h.quote, "source_url": card.url}
        for h in hints
    ]


def hint_result(card, hints, used=False):
    result = {
        "method": "local-model" if used else "rules",
        "hints": cited(card, hints),
    }
    if profiles := published_profiles(card):
        result["profiles"] = profiles
    if guidance := list(publisher_guidance(card)):
        result["guidance"] = guidance
        # A general starting point may violate a separate production bound.
        # Preserve both citations but require an explicit choice in that case.
        for guide in guidance:
            if guide["key"] != "temperature_bound":
                continue
            for hint in result["hints"][:]:
                if hint["key"] == "temp" and hint["value"] >= float(guide["value"]):
                    result["hints"].remove(hint)
                    result.setdefault("profiles", []).append(
                        {"label": "General starting point", "hints": [hint]}
                    )
    return result


class SuggestionService:
    def __init__(self, jobs, helper):
        self.jobs = jobs
        self.helper = helper
        self._cache = OrderedDict()
        self._locks = [asyncio.Lock() for _ in range(32)]

    async def card(self, repo, revision, *, rules_only=False):
        PinnedModelCard(repo, revision, "README.md", "")
        key = (repo, revision, "disabled" if rules_only else self.helper.status())
        async with self._locks[hash(key) % len(self._locks)]:
            return await self._card(key)

    async def _card(self, key):
        repo, revision, status = key
        if key in self._cache:
            self._cache.move_to_end(key)
            return self._cache[key]
        source = await self.jobs.hf_readme(repo, revision, with_origin=True)
        if source is None:
            return {"method": "rules", "hints": []}
        card = PinnedModelCard(repo, revision, *source)
        # Independently scan the full pinned card. Only run the existing
        # optional helper when it can add an independently checked fact.
        base = await asyncio.to_thread(publisher_settings, card)
        if status == "ready" and getattr(self.helper, "model_id", "smol") != "smol":
            from .setup_interpretation import interpret

            result = await asyncio.to_thread(hint_result, card, base.values())
            if await interpret(card, result, self.helper):
                self._remember(key, result)
            return result
        assisted = (
            await asyncio.to_thread(publisher_settings, card, assisted=True)
            if key[2] == "ready"
            else {}
        )
        # Let the model interpret unfamiliar phrasing. The numeric values still
        # come from the card, and these weaker claims require explicit review.
        review = {
            k: h
            for k, h in (
                await asyncio.to_thread(publisher_settings, card, review=True)
                if key[2] == "ready"
                else {}
            ).items()
            if k in SAMPLING and k not in base and k not in assisted
        }
        candidates = {k: h for k, h in (assisted | review).items() if k not in base}
        lines = excerpts(card, dict.fromkeys(h.quote for h in candidates.values()))
        raw = await self.helper.extract(lines) if lines else ""
        selected = selected_evidence(raw, lines, candidates)
        extras = [h for k, h in selected.items() if k in review]
        base.update({k: h for k, h in selected.items() if k in assisted})
        result = await asyncio.to_thread(
            hint_result, card, base.values(), bool(selected)
        )
        if extras:
            result.setdefault("profiles", []).append(
                {"label": "Local helper · review", "hints": cited(card, extras)}
            )
        if raw is not None or key[2] != "ready":
            self._remember(key, result)
        return result

    def _remember(self, key, result):
        self._cache[key] = result
        while len(self._cache) > 128:
            self._cache.popitem(last=False)
