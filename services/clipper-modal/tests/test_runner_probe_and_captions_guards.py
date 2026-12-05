import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner
from spawn_clipper.policy import PolicyError


class RunnerProbeAndCaptionGuardsTest(unittest.TestCase):
    def _completed(self, stdout: str, returncode: int = 0) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(args=["ffprobe"], returncode=returncode, stdout=stdout, stderr="")

    def test_probe_size_rejects_non_dict_stream_and_bool_dimensions_as_policy_error(self):
        malformed_payloads = [
            json.dumps({"streams": ["not-a-dict"]}),
            json.dumps({"streams": [{"width": True, "height": 1080}]}),
            json.dumps({"streams": [{"width": 1920, "height": False}]}),
            json.dumps({"streams": [{"width": 1920, "height": 1080, "side_data_list": ["rotation"]}]}),
            json.dumps({"streams": [{"width": 1920, "height": 1080, "side_data_list": [{"rotation": True}]}]}),
            json.dumps({"streams": [{"width": 1920, "height": 1080, "side_data_list": [{"rotation": "nan"}]}]}),
        ]
        for payload in malformed_payloads:
            with self.subTest(payload=payload):
                with patch.object(runner.subprocess, "run", return_value=self._completed(payload)):
                    with self.assertRaises(PolicyError) as ctx:
                        runner._probe_size(Path("/tmp/source.mp4"))
                    self.assertEqual(ctx.exception.code, "RENDER_FAILED")

    def test_probe_size_accepts_null_side_data_list(self):
        payload = json.dumps({"streams": [{"width": 1920, "height": 1080, "side_data_list": None}]})
        with patch.object(runner.subprocess, "run", return_value=self._completed(payload)):
            self.assertEqual(runner._probe_size(Path("/tmp/source.mp4")), (1920, 1080))

    def test_ass_and_words_match_captions_handle_non_dict_entries_without_attribute_error(self):
        words = [
            {"from_ms": 0, "to_ms": 500, "text": "hello"},
            {"from_ms": 500, "to_ms": 1000, "text": "world"},
        ]
        captions = [None, "not-a-dict", {"text": "hello world", "from_ms": 0, "to_ms": 1000}]
        self.assertTrue(runner._words_match_captions(captions, words, 2000))
        ass = runner._ass(captions, words, duration_ms=2000)
        self.assertIn("Karaoke", ass)
        self.assertFalse(runner._words_match_captions("not-a-list", words, 2000))  # type: ignore[arg-type]

    def test_words_match_captions_checks_all_captions_above_32(self):
        captions = [
            {"text": f"w{i}", "from_ms": i * 100, "to_ms": (i + 1) * 100}
            for i in range(33)
        ]
        words_33 = [
            {"text": f"w{i}", "from_ms": i * 100, "to_ms": (i + 1) * 100}
            for i in range(33)
        ]
        words_32 = words_33[:32]
        self.assertTrue(runner._words_match_captions(captions, words_33, 5000))
        self.assertFalse(runner._words_match_captions(captions, words_32, 5000))

    def test_transcript_ignores_non_string_language_whitespace_language_and_non_string_text(self):
        for bad_lang in (123, ["en"], {"code": "en"}, True, "   \t\n  "):
            with self.subTest(bad_lang=bad_lang):
                result = runner._transcript({"language": bad_lang, "segments": []}, 10_000)
                self.assertEqual(result["language"], "unknown")

        result = runner._transcript(
            {
                "language": "  en  ",
                "segments": [
                    {"start": 0.0, "end": 1.0, "text": ["not", "a", "string"]},
                    {"start": 1.0, "end": 2.0, "text": 42},
                    {"start": 2.0, "end": 3.0, "text": "real speech"},
                ],
            },
            10_000,
        )
        self.assertEqual(result["language"], "en")
        self.assertEqual([seg["text"] for seg in result["segments"]], ["real speech"])


if __name__ == "__main__":
    unittest.main()
