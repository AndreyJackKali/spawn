import unittest

from spawn_clipper.policy import windows_from_transcript


class TranscriptWindowRefusedTextTest(unittest.TestCase):
    def test_blank_or_refused_segment_suggests_no_window(self):
        segments = [
            {"start_ms": 0, "end_ms": 20000, "text": "\u200b\u2060"},
            {"start_ms": 20000, "end_ms": 40000, "text": "safe\u202eevil"},
            {"start_ms": 40000, "end_ms": 60000, "text": "real speech here"},
        ]
        clips = windows_from_transcript(segments, 60000, 4)
        self.assertEqual(len(clips), 1)
        self.assertEqual(clips[0]["in_ms"], 40000)
        self.assertEqual(clips[0]["captions"][0]["text"], "real speech here")


if __name__ == "__main__":
    unittest.main()
