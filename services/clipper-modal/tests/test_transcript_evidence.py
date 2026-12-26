import json
import math
import unittest
from copy import deepcopy

from spawn_clipper.policy import PolicyError, parse_job_request, suggestion_document
from spawn_clipper.runner import _transcript, _transcript_words
from spawn_clipper.transcript import MAX_SEGMENTS, MAX_TEXT_BYTES, normalize_transcript
from test_policy import _job


def normalized(raw, duration_ms=1_800_000):
    return normalize_transcript(raw, duration_ms, _transcript_words)


class TranscriptEvidenceTest(unittest.TestCase):
    def test_language_label_rejects_noncharacters(self):
        # Noncharacters are category Cn, so the Cf/control guards miss
        # them: a label of only U+FFFE passed as visible text, and an
        # embedded one made distinct labels render the same.
        for language in ("\ufffe", "\ufdd0", "en\uffff", "e\U0001fffex", "en\ufdef"):
            with self.subTest(language=language), self.assertRaisesRegex(PolicyError, "TRANSCRIPT_LANGUAGE_INVALID"):
                normalized({"language": language, "segments": []})
        self.assertEqual(normalized({"language": "en", "segments": []})["language"], "en")

    def test_language_label_rejects_control_and_bidi_characters(self):
        for language in ("en\u202eevil", "en\nx", "en\x7f"):
            with self.subTest(language=language), self.assertRaisesRegex(PolicyError, "TRANSCRIPT_LANGUAGE_INVALID"):
                normalized({"language": language, "segments": []})
        self.assertEqual(normalized({"language": "en", "segments": []})["language"], "en")

    def test_segment_text_rejects_control_and_bidi_characters(self):
        for text in ("hello\u202eevil", "hello\x00world", "hello\x7f", "hello\u2066world"):
            with self.subTest(text=text), self.assertRaisesRegex(PolicyError, "TRANSCRIPT_TEXT_INVALID"):
                normalized({"segments": [{"start": 0, "end": 1, "text": text}]})
        # Tab/newline are ordinary transcript whitespace and stay allowed.
        value = normalized({"segments": [{"start": 0, "end": 1, "text": "line\nbreak\ttab"}]})
        self.assertEqual(value["segments"][0]["text"], "line\nbreak\ttab")

    def test_tag_characters_in_segment_or_word_text_are_not_retained(self):
        # Invisible TAG payload in evidence text would burn into captions
        # the reviewer never saw; segment text refuses it like a bidi
        # override, and a word carrying it drops the word timings only.
        with self.assertRaisesRegex(PolicyError, "TRANSCRIPT_TEXT_INVALID"):
            normalized({"segments": [
                {"start": 0, "end": 1, "text": "hello\U000e0041world"}]})
        self.assertEqual(_transcript({"segments": [
            {"start": 0, "end": 1, "text": "hello\U000e0041world"}]}, 2000)["segments"], [])
        raw = {"segments": [{"start": 0, "end": 2, "text": "Hello world", "words": [
            {"start": .1, "end": .4, "word": "Hello\U000e0041"},
            {"start": .6, "end": 1.3, "word": "world"},
        ]}]}
        value = normalized(raw)
        self.assertEqual(value["segments"][0]["text"], "Hello world")
        self.assertNotIn("words", value["segments"][0])
        self.assertEqual(value["evidence"]["word_timed_segments"], 0)

    def test_retains_beginning_middle_and_end_without_a_prefix_limit(self):
        segments = [{"start": i, "end": i + .75, "text": f"Sentence {i}."} for i in range(1800)]
        raw = {"language": "en", "segments": segments}
        evidence = normalized(raw)
        self.assertEqual(len(_transcript(raw, 1_800_000)["segments"]), 512)
        self.assertEqual(len(evidence["segments"]), 1800)
        for index in (0, 900, 1799):
            self.assertEqual(evidence["segments"][index]["text"], f"Sentence {index}.")
        self.assertEqual(evidence["evidence"]["input_segments"], 1800)
        self.assertEqual(evidence["evidence"]["retained_segments"], 1800)
        self.assertEqual(evidence["evidence"]["scope"], "returned_transcript")

    def test_blank_segments_do_not_consume_the_retained_segment_cap(self):
        segments = [{"start": i, "end": i + .5, "text": "  "} for i in range(512)]
        segments.append({"start": 600, "end": 601, "text": "Real speech."})
        value = _transcript({"language": "en", "segments": segments}, 1_800_000)
        self.assertEqual([s["text"] for s in value["segments"]], ["Real speech."])

    def test_preserves_complete_long_text_and_multibyte_accounting(self):
        text = "This complete thought must survive. " * 40 + "終了。"
        value = normalized({"segments": [{"start": 1, "end": 30, "text": text}]})
        self.assertEqual(value["segments"][0]["text"], text)
        self.assertEqual(value["evidence"]["text_bytes"], len(text.encode("utf-8")))

    def test_accounts_for_empty_segments_without_claiming_silence_until_eof(self):
        value = normalized({"segments": [
            {"text": "  "}, {"start": 5, "end": 6, "text": "Done."},
        ]})
        self.assertEqual(value["segments"][-1]["end_ms"], 6000)
        self.assertEqual(value["evidence"]["source_duration_ms"], 1_800_000)
        self.assertEqual(value["evidence"]["empty_segments"], 1)
        self.assertEqual(normalized({"segments": []})["segments"], [])

    def test_bidi_only_segment_is_rejected_not_counted_empty(self):
        # Prohibited bidi controls keep their TRANSCRIPT_TEXT_INVALID
        # rejection even though they are also blank-rendering-only.
        for text in ("\u202e", "\u2066\u200b"):
            with self.subTest(text=text):
                with self.assertRaises(PolicyError) as caught:
                    normalized({"segments": [{"start": 0, "end": 1, "text": text}]})
                self.assertEqual(caught.exception.code, "TRANSCRIPT_TEXT_INVALID")

    def test_runner_visibility_uses_retained_500_characters(self):
        # Visible text past the 500-character cut cannot rescue a caption
        # whose retained text is entirely Braille blanks.
        value = _transcript({"segments": [
            {"start": 0, "end": 1, "text": "\u2800" * 500 + "Scene"},
        ]}, 2000)
        self.assertEqual(value["segments"], [])

    def test_blank_rendering_only_segments_and_words_are_empty(self):
        # strip() removes none of these, so a segment of only zero-width /
        # filler characters was retained as a caption that displays blank,
        # and evidence counted it as retained speech instead of empty.
        for text in ("\u200b", "\u2800", "\ufeff", "\u200d", "\u2060", " \u3164 ", "\u115f\u1160"):
            with self.subTest(text=text):
                value = normalized({"segments": [
                    {"start": 0, "end": 1, "text": text},
                    {"start": 1, "end": 2, "text": "Done."},
                ]})
                self.assertEqual([s["text"] for s in value["segments"]], ["Done."])
                self.assertEqual(value["evidence"]["empty_segments"], 1)
                self.assertEqual(_transcript({"segments": [
                    {"start": 0, "end": 1, "text": text},
                ]}, 2000)["segments"], [])
        # A blank-only word drops the word timings, not the sentence, on
        # both the evidence path and the legacy word normalizer.
        raw = {"segments": [{"start": 0, "end": 2, "text": "Hello world", "words": [
            {"start": .1, "end": .4, "word": "\u200b"},
        ]}]}
        self.assertNotIn("words", normalized(raw)["segments"][0])
        self.assertEqual(_transcript_words(raw["segments"][0]["words"], 0, 2000), [])
        # Zero-width characters inside visible text stay allowed (word-break
        # hints and joiners in real scripts).
        value = normalized({"segments": [{"start": 0, "end": 1, "text": "hello\u200bworld"}]})
        self.assertEqual(value["segments"][0]["text"], "hello\u200bworld")

    def test_keeps_overlapping_speech_in_source_order(self):
        value = normalized({"segments": [
            {"start": 4, "end": 8, "text": "Second."},
            {"start": 1, "end": 6, "text": "First."},
        ]})
        self.assertEqual([s["text"] for s in value["segments"]], ["First.", "Second."])
        self.assertEqual(value["segments"][0]["end_ms"], 6000)

    def test_exact_duplicate_segment_is_retained_once(self):
        # The same segment reported twice (identical timing, text and word
        # timings) is one utterance: retaining both counted the evidence
        # twice and the overlapping-caption merge doubled its text. A
        # same-timing segment with different text is another voice.
        segment = {"start": 0, "end": 2, "text": "Hello world", "words": [
            {"start": .1, "end": .4, "word": "Hello"},
            {"start": .6, "end": 1.3, "word": "world"},
        ]}
        raw = {"segments": [segment, deepcopy(segment),
                            {"start": 0, "end": 2, "text": "Other voice."}]}
        value = normalized(raw)
        self.assertEqual([s["text"] for s in value["segments"]],
                         ["Hello world", "Other voice."])
        self.assertEqual(value["evidence"]["retained_segments"], 2)
        self.assertEqual(value["evidence"]["text_bytes"],
                         len("Hello world".encode()) + len("Other voice.".encode()))
        legacy = _transcript(raw, 1_800_000)
        self.assertEqual([s["text"] for s in legacy["segments"]],
                         ["Hello world", "Other voice."])

    def test_does_not_invent_partial_word_timing(self):
        raw = {"segments": [{"start": 0, "end": 2, "text": "Hello world", "words": [
            {"start": .1, "end": .4, "word": "Hello"},
            {"start": .6, "end": 1.3, "word": "world"},
        ]}]}
        valid = normalized(raw)
        self.assertEqual(valid["evidence"]["word_timed_segments"], 1)
        changed = deepcopy(raw)
        changed["segments"][0]["words"][1]["start"] = .3
        partial = normalized(changed)
        self.assertNotIn("words", partial["segments"][0])
        self.assertEqual(partial["evidence"]["word_timed_segments"], 0)
        changed["segments"][0]["words"][1]["start"] = True
        self.assertNotIn("words", normalized(changed)["segments"][0])
        changed["segments"][0]["words"][1]["start"] = 10 ** 500
        self.assertNotIn("words", normalized(changed)["segments"][0])

    def test_word_timing_at_exact_half_millisecond_matches_segment_rounding(self):
        # 0.0625s is exactly 62.5ms in binary. Segment boundaries round
        # half-up to 63ms (transcript._milliseconds); word boundaries must
        # use the same rule, or the word starts before its segment and
        # every word timing is dropped.
        raw = {"segments": [{"start": .0625, "end": 1, "text": "Hello", "words": [
            {"start": .0625, "end": .5, "word": "Hello"},
        ]}]}
        value = normalized(raw)
        self.assertEqual(value["segments"][0]["start_ms"], 63)
        self.assertEqual(value["segments"][0]["words"], [
            {"start_ms": 63, "end_ms": 500, "text": "Hello"},
        ])
        self.assertEqual(value["evidence"]["word_timed_segments"], 1)
        legacy = _transcript(raw, 2000)
        self.assertEqual(legacy["segments"][0]["start_ms"], 63)
        self.assertEqual(legacy["segments"][0]["words"], [
            {"start_ms": 63, "end_ms": 500, "text": "Hello"},
        ])

    def test_sub_millisecond_segment_at_media_edge_is_not_refused(self):
        # 0.9996s..1.0000s in a 1000ms clip rounds half-up to
        # 1000ms..1000ms: an empty interval that used to refuse the whole
        # transcript (evidence path) / drop the segment (legacy path).
        raw = {"segments": [{"start": .9996, "end": 1.0, "text": "Edge."}]}
        self.assertEqual(
            [(s["start_ms"], s["end_ms"]) for s in normalized(raw, 1000)["segments"]],
            [(999, 1000)],
        )
        self.assertEqual(
            [(s["start_ms"], s["end_ms"]) for s in _transcript(raw, 1000)["segments"]],
            [(999, 1000)],
        )
        # An end half a millisecond past the media rounds to 1001ms and
        # clamps to the duration instead of refusing.
        raw = {"segments": [{"start": .5, "end": 1.0005, "text": "Tail."}]}
        self.assertEqual(
            [(s["start_ms"], s["end_ms"]) for s in normalized(raw, 1000)["segments"]],
            [(500, 1000)],
        )
        self.assertEqual(
            [(s["start_ms"], s["end_ms"]) for s in _transcript(raw, 1000)["segments"]],
            [(500, 1000)],
        )
        # A genuinely empty or out-of-range segment still refuses/drops.
        with self.assertRaises(PolicyError):
            normalized({"segments": [{"start": .5, "end": .5, "text": "Empty."}]}, 1000)
        self.assertEqual(
            _transcript({"segments": [{"start": .5, "end": .5, "text": "Empty."}]}, 1000)["segments"],
            [],
        )

    def test_invalid_or_excessive_evidence_refuses_instead_of_slicing(self):
        for segment in (
            {"start": math.nan, "end": 1, "text": "invalid"},
            {"start": 10 ** 500, "end": 1, "text": "invalid"},
            {"start": True, "end": 1, "text": "invalid"},
            {"start": -1, "end": 1, "text": "invalid"},
            {"start": 0, "end": 1801, "text": "invalid"},
            {"start": 0, "end": 1, "text": "a" * 4001},
            {"start": 0, "end": 1, "text": "\ud800"},
        ):
            with self.subTest(segment=segment), self.assertRaises(PolicyError):
                normalized({"segments": [segment]})
        with self.assertRaisesRegex(PolicyError, "TRANSCRIPT_SEGMENT_LIMIT"):
            normalized({"segments": [{"text": ""}] * (MAX_SEGMENTS + 1)})
        with self.assertRaisesRegex(PolicyError, "TRANSCRIPT_TEXT_LIMIT"):
            normalized({"segments": [{"start": i, "end": i + 1, "text": "a" * 4000}
                                     for i in range(MAX_TEXT_BYTES // 4000 + 1)]})

    def test_word_text_rejects_control_and_bidi_without_losing_the_sentence(self):
        # Segment text refuses bidi overrides and controls because it is
        # burned in as captions; word text is burned in the same way, so a
        # clean segment must not retain word timings carrying them.
        for word in ("Hello\u202eworld", "Hello\x00world", "Hello\u2066world"):
            raw = {"segments": [{"start": 0, "end": 2, "text": "Hello world", "words": [
                {"start": .1, "end": .4, "word": word},
            ]}]}
            with self.subTest(word=word):
                value = normalized(raw)
                self.assertEqual(value["segments"][0]["text"], "Hello world")
                self.assertNotIn("words", value["segments"][0])
                self.assertEqual(value["evidence"]["word_timed_segments"], 0)

    def test_word_limits_match_utf16_without_losing_the_sentence(self):
        text = "\U0001f600" * 33
        value = normalized({"segments": [{"start": 0, "end": 2, "text": text,
                            "words": [{"start": 0, "end": 2, "word": text}]}]})
        self.assertEqual(value["segments"][0]["text"], text)
        self.assertNotIn("words", value["segments"][0])
        self.assertEqual(value["evidence"]["word_timed_segments"], 0)

    def test_new_protocol_is_explicit_and_legacy_wire_remains_unchanged(self):
        old = parse_job_request(_job())
        self.assertNotIn("analysis_protocol", old)
        new = parse_job_request(_job(analysis_protocol="spawn.clip-transcript.v2"))
        value = suggestion_document(new, normalized({"segments": []}, 30_000), [],
                                    moment="transcript_windows_no_llm", audio_left_infra=False, frame=None)
        self.assertEqual(value["version"], "spawn-clip-suggestion-v2")
        self.assertEqual(value["source_sha256"], new["source_sha256"])
        legacy = suggestion_document(old, {"language": "en", "segments": []}, [],
                                     moment="transcript_windows_no_llm", audio_left_infra=False, frame=None)
        self.assertEqual(legacy["version"], "spawn-clip-suggestion-v1")
        self.assertNotIn("source_sha256", legacy)
        with self.assertRaisesRegex(PolicyError, "ANALYSIS_PROTOCOL_UNSUPPORTED"):
            parse_job_request(_job(analysis_protocol="invented"))
        with self.assertRaisesRegex(PolicyError, "ANALYSIS_RENDER_UNSUPPORTED"):
            parse_job_request(_job(analysis_protocol="spawn.clip-transcript.v2", render_clips=True,
                                  clip_put_urls=["https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=abc"] * 3))


if __name__ == "__main__":
    unittest.main()
