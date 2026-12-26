"""A picked short from an anamorphic source is centre-cropped by its displayed size."""
import unittest

from spawn_clipper import runner


class ShortsSampleAspectTest(unittest.TestCase):
    def test_picked_short_crop_uses_the_displayed_picture(self):
        # 1440x1080 stored at SAR 4:3 is a 16:9 picture, so its 9:16 centre
        # strip is the same share of the displayed width as a square-pixel
        # 1920x1080 source, not the wider strip of the stored 4:3 grid.
        clips = runner._from_shorts(
            [{"start": 2.0, "end": 8.0, "title": "good clip"}],
            {"language": "en", "segments": []},
            {"duration_ms": 30_000, "max_clips": 5, "aspect": "9:16"},
            {"width": 1440, "height": 1080},
            4 / 3,
        )
        self.assertEqual(len(clips), 1)
        self.assertAlmostEqual(clips[0]["crop"]["width"], (9 / 16) / (16 / 9))
        self.assertAlmostEqual(clips[0]["crop"]["x"], (1 - (9 / 16) / (16 / 9)) / 2)


if __name__ == "__main__":
    unittest.main()
