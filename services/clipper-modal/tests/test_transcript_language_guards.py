import unittest

from spawn_clipper.policy import PolicyError
from spawn_clipper.runner import _transcript, _transcript_words
from spawn_clipper.transcript import normalize_transcript


class TranscriptLanguageGuardTest(unittest.TestCase):
    def test_rejects_falsy_non_string_language_values(self):
        for bad_language in (False, 0, 0.0, [], {}):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": []},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")

    def test_rejects_unpaired_surrogate_language_with_language_invalid_code(self):
        with self.assertRaises(PolicyError) as caught:
            normalize_transcript(
                {"language": "\ud800", "segments": []},
                10_000,
                _transcript_words,
            )
        self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")

    def test_absent_none_or_empty_string_language_defaults_to_unknown(self):
        for raw in (
            {"segments": []},
            {"language": None, "segments": []},
            {"language": "", "segments": []},
        ):
            with self.subTest(raw=raw):
                result = normalize_transcript(raw, 10_000, _transcript_words)
                self.assertEqual(result["language"], "unknown")

    def test_whitespace_only_language_defaults_to_unknown_and_padding_is_stripped(self):
        for raw_language, expected in (("   ", "unknown"), (" en ", "en")):
            with self.subTest(language=raw_language):
                result = normalize_transcript(
                    {"language": raw_language, "segments": []},
                    10_000,
                    _transcript_words,
                )
                self.assertEqual(result["language"], expected)

    def test_rejects_zero_width_and_format_characters_in_language(self):
        # The language is an identifier-like evidence label: a zero-width or
        # other format character renders blank (or not at all), so a label of
        # only those passes as non-empty yet displays as nothing, and an
        # embedded one makes distinct labels render identically. Line and
        # paragraph separators split the label the same way a newline would.
        for bad_language in (
            "\u200b",
            "\u2060",
            "\ufeff",
            "\u00ad",
            "\u061c",
            "e\u200bn",
            "en\u2028x",
            "en\u2029x",
            # Blank-rendering but not format characters (Lo/So): Hangul
            # fillers and braille pattern blank display as nothing too.
            "\u3164",
            "\u115f",
            "\u2800",
            "e\u2800n",
            "\uffa0",
            "e\uffa0n",
            "\u1160",
            "e\u1160n",
            "\u034f",
            "e\u034fn",
            # Khmer inherent vowels U+17B4/U+17B5 are in the blank-filler
            # set has_visible_text applies to segment text; the language
            # guard must refuse them too, alone and embedded.
            "\u17b4",
            "\u17b5",
            "e\u17b4n",
            "e\u17b5n",
        ):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": []},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")

    def test_joiners_in_a_visible_language_label_stay_allowed(self):
        # ZWNJ/ZWJ are format characters too, but real scripts need them.
        result = normalize_transcript(
            {"language": "fa\u200cIR", "segments": []},
            10_000,
            _transcript_words,
        )
        self.assertEqual(result["language"], "fa\u200cIR")
        # A ZWJ inside a visible word (Devanagari conjunct) stays too.
        result = normalize_transcript(
            {"language": "\u0939\u093f\u0928\u094d\u200d\u0926\u0940", "segments": []},
            10_000,
            _transcript_words,
        )
        self.assertEqual(
            result["language"], "\u0939\u093f\u0928\u094d\u200d\u0926\u0940"
        )
        # Interior whitespace between visible characters stays too.
        result = normalize_transcript(
            {"language": "zh Hans", "segments": []},
            10_000,
            _transcript_words,
        )
        self.assertEqual(result["language"], "zh Hans")

    def test_rejects_blank_only_joiner_and_variation_selector_labels(self):
        # Joiners and variation selectors only modify a visible base
        # character; a label of nothing but those renders blank, the same
        # as the zero-width labels above.
        for bad_language in (
            "\u200d",
            "\u200c",
            "\u200c\u200d",
            "\ufe0f",
            "\ufe00",
            "\U000e0100",
            "\u200d\ufe0f",
            " \u200d ",
            "\u200d \u200c",
            "\ufe0f \u200d",
        ):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": []},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")


    def test_rejects_lone_combining_mark_language_labels(self):
        # Mn/Me marks only modify a visible base character; a label of
        # nothing but those renders blank, like the joiner-only labels
        # above, but the marks are not Cf so they passed the guard.
        for bad_language in ("\u0301", "\u20d0", " \u0301 ", "\u0301\u093c"):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": []},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")

    def test_lone_combining_mark_language_label_v1_falls_back_like_v2_refuses(self):
        # Paired v1/v2: jobs without analysis_protocol take the legacy
        # _transcript path, which retained the first 32 characters of the
        # language label unchecked, so a mark-only label reached the v1
        # suggestion document even though v2 refuses it. The legacy path
        # keeps its "unknown" fallback instead of raising.
        segment = {"start": 0, "end": 1, "text": "hello"}
        for bad_language in ("\u0301", "\u20d0", " \u0301 ", "\u0301\u093c"):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": [segment]},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")
                legacy = _transcript(
                    {"language": bad_language, "segments": [segment]}, 10_000
                )
                self.assertEqual(legacy["language"], "unknown")
                self.assertEqual(len(legacy["segments"]), 1)

    def test_decomposed_visible_language_label_stays_allowed_on_v1_and_v2(self):
        segment = {"start": 0, "end": 1, "text": "hello"}
        raw = {"language": "e\u0301n", "segments": [segment]}
        self.assertEqual(
            normalize_transcript(raw, 10_000, _transcript_words)["language"],
            "e\u0301n",
        )
        self.assertEqual(_transcript(raw, 10_000)["language"], "e\u0301n")

    def test_rejects_private_use_language_labels_on_v1_and_v2(self):
        # Private-use characters (category Co) have no assigned glyph or
        # meaning in an identifier-like label: a label of only those
        # displays as blank/tofu yet passed as visible text, and an
        # embedded one makes distinct labels render the same, like the
        # format characters above. Paired v1/v2: the legacy path keeps
        # its "unknown" fallback instead of raising.
        segment = {"start": 0, "end": 1, "text": "hello"}
        for bad_language in ("\ue000", "\uf8ff", "\U000f0000", "e\ue000n", "en\U0010fffd"):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": [segment]},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")
                legacy = _transcript(
                    {"language": bad_language, "segments": [segment]}, 10_000
                )
                self.assertEqual(legacy["language"], "unknown")
                self.assertEqual(len(legacy["segments"]), 1)

    def test_unassigned_language_label_v1_falls_back_like_v2_refuses(self):
        # Paired v1/v2: an unassigned code point (category Cn) is no
        # character at all, so a label of only those displays as nothing
        # and an embedded one makes distinct labels render the same. It
        # is not Cf/Mn/Me, so both guards retained it.
        segment = {"start": 0, "end": 1, "text": "hello"}
        for bad_language in ("\u0378", "\u0530", "e\u0378n", "en\u0530"):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": [segment]},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")
                legacy = _transcript(
                    {"language": bad_language, "segments": [segment]}, 10_000
                )
                self.assertEqual(legacy["language"], "unknown")
                self.assertEqual(len(legacy["segments"]), 1)

    def test_specials_language_label_v1_falls_back_like_v2_refuses(self):
        # Paired v1/v2: the Specials block has no glyph of its own --
        # U+FFF0-U+FFF8 are unassigned and U+FFFC/U+FFFD are the object
        # replacement and replacement characters -- so a label carrying
        # one renders as a box or nothing and distinct labels collapse,
        # the set mods/check.mjs refuses in a mod name. Neither is Cf,
        # so both paths retained them. The legacy path keeps its
        # "unknown" fallback instead of raising.
        segment = {"start": 0, "end": 1, "text": "hello"}
        for bad_language in ("\ufff0", "\ufff8", "\ufffc", "\ufffd", "e\ufff8n", "en\ufffcx"):
            with self.subTest(language=bad_language):
                with self.assertRaises(PolicyError) as caught:
                    normalize_transcript(
                        {"language": bad_language, "segments": [segment]},
                        10_000,
                        _transcript_words,
                    )
                self.assertEqual(caught.exception.code, "TRANSCRIPT_LANGUAGE_INVALID")
                legacy = _transcript(
                    {"language": bad_language, "segments": [segment]}, 10_000
                )
                self.assertEqual(legacy["language"], "unknown")
                self.assertEqual(len(legacy["segments"]), 1)

    def test_combining_mark_on_a_visible_language_label_stays_allowed(self):
        result = normalize_transcript(
            {"language": "e\u0301n", "segments": []},
            10_000,
            _transcript_words,
        )
        self.assertEqual(result["language"], "e\u0301n")


if __name__ == "__main__":
    unittest.main()
