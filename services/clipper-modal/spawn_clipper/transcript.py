from __future__ import annotations

import math
import unicodedata

from spawn_clipper.policy import (
    MAX_CAPTION_WORD_TEXT,
    MAX_CAPTION_WORDS,
    MAX_DURATION_MS,
    PolicyError,
    has_visible_text,
)

EVIDENCE_VERSION = "spawn.clip-transcript.v2"
MAX_SEGMENTS = 16_384
MAX_SEGMENT_CHARACTERS = 4_000
MAX_TEXT_BYTES = 256 * 1024


def _forbidden_text_characters(text: str) -> bool:
    # TAG characters (U+E0000-U+E007F) are in the set for the same reason
    # policy._caption_text_invalid refuses them: invisible payload in text
    # that is reviewed and later burned in as captions.
    return any((ord(char) < 0x20 and char not in "\t\n\r")
               or 0x7F <= ord(char) <= 0x9F
               or 0x202A <= ord(char) <= 0x202E
               or 0x2066 <= ord(char) <= 0x2069
               or 0xE0000 <= ord(char) <= 0xE007F for char in text)


def normalize_transcript(raw: object, duration_ms: int, normalize_words) -> dict:
    if not isinstance(raw, dict) or not isinstance(raw.get("segments"), list):
        raise PolicyError("TRANSCRIPT_INVALID")
    if isinstance(duration_ms, bool) or not isinstance(duration_ms, int) or not 0 < duration_ms <= MAX_DURATION_MS:
        raise PolicyError("TRANSCRIPT_DURATION_INVALID")
    source_segments = raw["segments"]
    if len(source_segments) > MAX_SEGMENTS:
        raise PolicyError("TRANSCRIPT_SEGMENT_LIMIT")
    segments = []
    seen_segments = set()
    empty_segments = 0
    text_bytes = 0
    for segment in source_segments:
        if not isinstance(segment, dict) or not isinstance(segment.get("text"), str):
            raise PolicyError("TRANSCRIPT_INVALID")
        # Segment text is reviewed and later burned in as captions: a bidi
        # override can make it display differently from the evidence, and
        # other controls corrupt it. Same set policy._caption_text_invalid
        # refuses; tab/newline/CR are ordinary transcript whitespace.
        # Check the raw text, before stripping: strip() also removes the
        # whitespace-class controls (VT, FF, FS/GS/RS/US, NEL), so an edge
        # one was silently erased and accepted while the same character
        # inside the segment was refused. Prohibited characters are also
        # rejected when the segment is otherwise blank-rendering-only,
        # before blank-segment accounting below.
        if _forbidden_text_characters(segment["text"]):
            raise PolicyError("TRANSCRIPT_TEXT_INVALID")
        text = segment["text"].strip()
        # A blank-rendering-only segment is empty speech, exactly like a
        # whitespace-only one: retaining it would burn a blank caption and
        # count it as retained evidence instead of an empty segment.
        if not text or not has_visible_text(text):
            empty_segments += 1
            continue
        start = _milliseconds(segment.get("start"))
        end = _milliseconds(segment.get("end"))
        # Half-up rounding can collapse a real sub-millisecond segment to
        # an empty interval, or push an end that sits within half a
        # millisecond past the media duration one millisecond beyond it.
        # Widen/clamp that single rounded millisecond instead of refusing
        # the whole transcript for a segment the transcriber timed inside
        # (or a hair past) the media; genuinely out-of-range timings
        # still fail the check below.
        if end == duration_ms + 1 and start < duration_ms:
            end = duration_ms
        if start == end and segment["start"] < segment["end"] and 0 <= start <= duration_ms:
            if end < duration_ms:
                end += 1
            elif start > 0:
                start -= 1
        if not 0 <= start < end <= duration_ms:
            raise PolicyError("TRANSCRIPT_TIMING_INVALID")
        if _text_units(text) > MAX_SEGMENT_CHARACTERS:
            raise PolicyError("TRANSCRIPT_SEGMENT_TEXT_LIMIT")
        normalized = {"start_ms": start, "end_ms": end, "text": text}
        raw_words = segment.get("words")
        # The word normalizer retains at most MAX_CAPTION_WORDS words and
        # returns [] for a longer list, so timing-validating every word of
        # an oversized list is unbounded work for words that can never be
        # retained. Bound the list before scanning it, like the segment
        # and text caps above.
        word_times_valid = (
            isinstance(raw_words, list)
            and len(raw_words) <= MAX_CAPTION_WORDS
            and all(
                isinstance(word, dict) and all(
                    _valid_seconds(word.get(field)) for field in ("start", "end")
                ) for word in raw_words
            )
        )
        words = normalize_words(raw_words, start, end) if word_times_valid else []
        if words and all(_text_units(word["text"]) <= MAX_CAPTION_WORD_TEXT
                         and has_visible_text(word["text"])
                         and not _forbidden_text_characters(word["text"]) for word in words):
            normalized["words"] = words
        # An exact repeat of a retained segment (same timing, text and word
        # timings) is the same speech reported twice, not a second voice:
        # retaining it counted the evidence twice and the caption merge
        # joined its text onto itself ("hello hello"). A same-timing segment
        # with different text or words is a different voice and stays.
        key = (start, end, text, tuple(
            (word["start_ms"], word["end_ms"], word["text"])
            for word in normalized.get("words", [])
        ))
        if key in seen_segments:
            continue
        seen_segments.add(key)
        text_bytes += len(text.encode("utf-8"))
        if text_bytes > MAX_TEXT_BYTES:
            raise PolicyError("TRANSCRIPT_TEXT_LIMIT")
        segments.append(normalized)
    segments.sort(key=lambda segment: (segment["start_ms"], segment["end_ms"]))
    raw_language = raw.get("language")
    # The language is an identifier-like label in the evidence document;
    # refuse control/bidi characters, matching the label guards elsewhere.
    # Format characters (category Cf: zero-width space, word joiner, BOM,
    # soft hyphen, Arabic letter mark, tag characters, ...) render blank,
    # so a label of only those would pass as non-empty yet display as
    # nothing, and an embedded one makes distinct labels render the same.
    # ZWNJ/ZWJ stay allowed: real scripts need them. The line/paragraph
    # separators split the label like a newline would, and the Hangul
    # fillers (incl. halfwidth U+FFA0), the Khmer inherent vowels
    # U+17B4/U+17B5 / braille pattern blank render
    # blank without being Cf, and the combining grapheme joiner U+034F
    # is default-ignorable with no use in an identifier-like label.
    # Private-use characters (category Co) have no assigned meaning or
    # glyph outside a private agreement, so a label of only those
    # displays as blank/tofu and an embedded one makes distinct labels
    # render the same, exactly like the format characters above.
    # Unicode noncharacters (U+FDD0-U+FDEF and the U+FFFE/U+FFFF pair
    # ending every plane) are category Cn, so neither guard below sees
    # them: a label of only noncharacters passed as visible text, and
    # an embedded one makes distinct labels render the same, exactly
    # like the Cf characters refused here. They are permanently
    # reserved for internal use and never valid interchange text.
    # An unassigned code point (category Cn, e.g. U+0378 or U+0530) has
    # no character at all: alone it is a label that displays as nothing
    # (or a replacement glyph), and embedded it makes distinct labels
    # render the same, so refuse it too. Noncharacters and the Specials
    # block are also Cn; they stay with their own guards.
    # The Specials block has no glyph of its own either: U+FFF0-U+FFF8
    # are unassigned and U+FFFC/U+FFFD are the object replacement and
    # replacement characters, so distinct labels carrying them collapse
    # to the same box or nothing -- the set mods/check.mjs refuses in a
    # mod name. (U+FFF9-U+FFFB are Cf and refused above.)
    # Check the raw label, before stripping: strip() also removes the
    # whitespace-class controls and separators above, so an edge one was
    # silently erased and accepted while the same character inside the
    # label was refused.
    if isinstance(raw_language, str) and any(
        ord(char) < 0x20
        or 0x7F <= ord(char) <= 0x9F
        or 0xFFF0 <= ord(char) <= 0xFFF8
        or ord(char) in (0xFFFC, 0xFFFD)
        or char in "\u2028\u2029\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\u034f"
        or (unicodedata.category(char) == "Cf" and char not in "\u200c\u200d")
        or unicodedata.category(char) in ("Co", "Cn")
        for char in raw_language
    ):
        raise PolicyError("TRANSCRIPT_LANGUAGE_INVALID")
    if raw_language is None or (isinstance(raw_language, str) and not raw_language.strip()):
        language = "unknown"
    elif isinstance(raw_language, str):
        language = raw_language.strip()
    else:
        raise PolicyError("TRANSCRIPT_LANGUAGE_INVALID")
    # Joiners and variation selectors only modify a visible base
    # character, so a label of nothing but those still renders blank.
    # Mn/Me combining marks are the same: a lone mark has no base to
    # render on. They stay allowed inside a visible label; what is
    # refused is a label with no visible content once they are ignored.
    if not any(
        not char.isspace()
        and unicodedata.category(char) not in ("Mn", "Me")
        and char not in "\u200c\u200d"
        and not 0xFE00 <= ord(char) <= 0xFE0F
        and not 0xE0100 <= ord(char) <= 0xE01EF
        and not 0x180B <= ord(char) <= 0x180D
        and ord(char) != 0x180F
        for char in language
    ):
        raise PolicyError("TRANSCRIPT_LANGUAGE_INVALID")
    try:
        language_units = _text_units(language)
    except PolicyError as error:
        raise PolicyError("TRANSCRIPT_LANGUAGE_INVALID") from error
    if language_units > 32:
        raise PolicyError("TRANSCRIPT_LANGUAGE_INVALID")
    return {
        "language": language,
        "segments": segments,
        "evidence": {
            "version": EVIDENCE_VERSION,
            "scope": "returned_transcript",
            "normalization": "complete",
            "source_duration_ms": duration_ms,
            "input_segments": len(source_segments),
            "retained_segments": len(segments),
            "empty_segments": empty_segments,
            "word_timed_segments": sum(bool(segment.get("words")) for segment in segments),
            "text_bytes": text_bytes,
        },
    }


def _text_units(value: str) -> int:
    try:
        return len(value.encode("utf-16-le")) // 2
    except UnicodeEncodeError as error:
        raise PolicyError("TRANSCRIPT_TEXT_INVALID") from error


def _valid_seconds(value: object) -> bool:
    return type(value) in (int, float) and 0 <= value <= MAX_DURATION_MS / 1000


def _milliseconds(value: object) -> int:
    if not _valid_seconds(value):
        raise PolicyError("TRANSCRIPT_TIMING_INVALID")
    return int(math.floor(value * 1000 + .5))
