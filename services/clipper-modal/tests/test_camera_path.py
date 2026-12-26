import unittest
from spawn_clipper.camera_path import smooth_scene_camera, _interpolate_boxes
from spawn_clipper.framing import _smooth_analysis

class CameraPathTest(unittest.TestCase):
    def test_detect_stride_staircase_becomes_continuous_and_preserves_face(self):
        # Face moves three source pixels per frame, detector updates every four.
        faces = [(400 + (i//4)*12, 50, 180, 180) for i in range(120)]
        xs = [f[0] + 180 + 63 - 320 for f in faces]
        out = smooth_scene_camera(xs, faces, 30, 320, 1280)
        self.assertLessEqual(max(abs(b-a) for a,b in zip(out,out[1:])), 4)
        self.assertEqual(max(abs(b-a) for a,b in zip(xs,xs[1:])),12)
        for x, f in zip(out, _interpolate_boxes(faces)):
            self.assertLessEqual(x, f[0])
            self.assertGreaterEqual(x+320, f[0]+f[2])

    def test_static_face_is_static_and_edges_stay_bounded(self):
        self.assertEqual(smooth_scene_camera([100]*40,[(150,0,100,100)]*40,30,320,1280),[100]*40)
        for face in [(0,0,100,100),(1180,0,100,100)]:
            out=smooth_scene_camera([0]*40,[face]*40,30,320,1280)
            self.assertTrue(all(0<=x<=960 for x in out))

    def test_integer_crop_stays_inside_fractional_face_bounds(self):
        # Composition pad is 35 for a 100px face in a 320 crop, so the
        # feasible interval for fx=500.9 is [315.9, 465.9]: rounding the
        # clamped 465.9 up to 466 would clip the padded face edge.
        out = smooth_scene_camera([960]*40, [(500.9,0,100,100)]*40, 30, 320, 1280)
        self.assertTrue(all(316 <= x <= 465 for x in out), out)
        # The mirror bound: fx=500.1 gives [315.1, 465.1], and rounding
        # the clamped 315.1 down to 315 would clip the other edge.
        out = smooth_scene_camera([0]*40, [(500.1,0,100,100)]*40, 30, 320, 1280)
        self.assertTrue(all(316 <= x <= 465 for x in out), out)

    def test_integer_crop_keeps_raw_face_bound_after_a_fast_move(self):
        # The face jumps 300px in one frame. The smoothed composition
        # interval for frame 2 is about [184, 199] and the raw 10%-pad
        # interval for fx=400.3 is [355.3, 395]: they do not overlap, so
        # the raw clamp wins at 355.3. Rounding that to 355 put the crop
        # right edge at 455, inside the padded face edge at 455.3.
        boxes = [(100,0,50,50), (100,0,50,50), (400.3,0,50,50)]
        out = smooth_scene_camera([150]*3, boxes, 30, 100, 1000)
        self.assertTrue(356 <= out[2] <= 395, out)

    def test_integer_crop_keeps_raw_face_bound_when_the_overlap_holds_no_integer(self):
        # The composition and raw intervals share only about [416.30, 416.41],
        # which holds no integer. The pin must use the raw interval [416.3,
        # 580.3] (417) and, mirrored, keep the left margin (459), not round to
        # 416 or 460 past the padded face edge.
        for xs, positions, expected in (
            ([274, 402, 530], [344.05, 344.05, 600.3], 417),
            ([602, 474, 346], [735.95, 735.95, 479.7], 459),
        ):
            with self.subTest(positions=positions):
                boxes = [(x, 0, 200, 200) for x in positions]
                out = smooth_scene_camera(xs, boxes, 30, 404, 1280)
                self.assertEqual(out[-1], expected, out)

    def test_low_frame_rate_does_not_blend_seconds_apart(self):
        # The smoothing window is 400 ms wide. At 1-2 fps the nearest
        # neighbouring frame is already outside it, so each accepted
        # position stands on its own instead of being pulled halfway
        # toward positions a second or more away.
        xs = [0, 100, 0]
        self.assertEqual(smooth_scene_camera(xs, [None] * 3, 1, 320, 1280), xs)
        self.assertEqual(smooth_scene_camera(xs, [None] * 3, 2, 320, 1280), xs)
        # At 5 fps the neighbours sit exactly on the window edge and
        # smoothing still applies.
        self.assertNotEqual(smooth_scene_camera(xs, [None] * 3, 5, 320, 1280), xs)

    def test_smoothing_window_is_400ms_at_high_frame_rates(self):
        # 240 fps: the 400 ms window has radius 48 frames. A step at
        # frame 100 must already blend 31 frames earlier; the old
        # 30-frame cap left frame 69 at the raw position.
        xs = [0] * 100 + [100] * 100
        out = smooth_scene_camera(xs, [None] * 200, 240, 100, 1000)
        self.assertGreater(out[69], 0)
        self.assertLess(out[130], 100)
        self.assertEqual(out[0], 0)
        self.assertEqual(out[-1], 100)

    def test_missing_data_and_invalid_input(self):
        self.assertEqual(_interpolate_boxes([None,(1,2,3,4),None,(100,2,3,4)]),[None,(1,2,3,4),None,(100,2,3,4)])
        self.assertEqual(smooth_scene_camera([1,2],[],30,320,1280),[1,2])

    def test_shot_boundaries_and_general_are_never_blended(self):
        class Camera:
            crop_width=320
        c=Camera()
        def original(*args):
            c._spawn_faces=[None]*8
            return [0]*4+[None]*2+[900]*4
        out=_smooth_analysis(original)('v',[(0,4),(4,6),(6,10)],['TRACK','GENERAL','TRACK'],30,1280,720,c,None)
        self.assertEqual(out,[0]*4+[None]*2+[900]*4)

    def test_mapping_mismatch_is_not_silently_rendered(self):
        class Camera:
            crop_width=320
        def original(*args): return [1,2]
        with self.assertRaises(RuntimeError):
            _smooth_analysis(original)('v',[(0,2)],['TRACK'],30,1280,720,Camera(),None)

    def test_nonfinite_or_zero_width_boxes_do_not_poison_neighbors_or_bool_fps(self):
        import math
        from spawn_clipper.camera_path import frame_aligned_commands

        # One NaN detection box must not poison neighboring frames' 35% composition corridor.
        valid = (500.0, 50.0, 100.0, 100.0)
        corrupt = (math.nan, 50.0, 100.0, 100.0)
        xs = [0] * 10
        with_none = smooth_scene_camera(xs, [valid] * 4 + [None] + [valid] * 5, 30, 320, 1280)
        with_nan = smooth_scene_camera(xs, [valid] * 4 + [corrupt] + [valid] * 5, 30, 320, 1280)
        self.assertEqual(with_nan, with_none)
        self.assertEqual(_interpolate_boxes([valid, corrupt, valid])[1], None)
        self.assertEqual(_interpolate_boxes([valid, (500.0, 50.0, 0.0, 100.0), valid])[1], None)
        self.assertEqual(_interpolate_boxes([valid, (500.0, 50.0, -10.0, 100.0), valid])[1], None)
        self.assertEqual(_interpolate_boxes([valid, (500.0, 50.0, 100.0, 0.0), valid])[1], None)
        self.assertEqual(_interpolate_boxes([valid, (500.0, 50.0, 100.0, -25.0), valid])[1], None)
        self.assertEqual(
            smooth_scene_camera([0, 0, 0], [valid, (500.0, 50.0, 100.0, 0.0), valid], 30, 320, 1280),
            smooth_scene_camera([0, 0, 0], [valid, None, valid], 30, 320, 1280),
        )
        self.assertEqual(
            smooth_scene_camera([0, 0, 0], [valid, (500.0, 50.0, 100.0, -25.0), valid], 30, 320, 1280),
            smooth_scene_camera([0, 0, 0], [valid, None, valid], 30, 320, 1280),
        )

        with self.assertRaises(ValueError):
            frame_aligned_commands([100], True)
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], True, 320, 1280), [100, 200])

    def test_huge_int_overflow_bool_dimensions_and_nonfinite_positions_are_guarded(self):
        import math
        from spawn_clipper.camera_path import frame_aligned_commands

        valid = (500.0, 50.0, 100.0, 100.0)
        huge_box = (10**400, 50.0, 100.0, 100.0)

        # Huge integers in detection boxes must be treated as invalid (None), not raise OverflowError.
        self.assertEqual(_interpolate_boxes([valid, huge_box, valid])[1], None)
        self.assertEqual(
            smooth_scene_camera([0, 0, 0], [valid, huge_box, valid], 30, 320, 1280),
            smooth_scene_camera([0, 0, 0], [valid, None, valid], 30, 320, 1280),
        )

        # Huge-int / non-numeric fps and bool / NaN / inf dimensions must return xs unchanged instead of crashing.
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], 10**400, 320, 1280), [100, 200])
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], "30", 320, 1280), [100, 200])
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], 30, True, 1280), [100, 200])
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], 30, 320, True), [100, 200])
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], 30, math.nan, 1280), [100, 200])
        self.assertEqual(smooth_scene_camera([100, 200], [valid, valid], 30, 320, math.inf), [100, 200])
        self.assertEqual(smooth_scene_camera([100, math.inf], [valid, valid], 30, 320, 1280), [100, math.inf])
        self.assertEqual(smooth_scene_camera([100, 10**400], [valid, valid], 30, 320, 1280), [100, 10**400])

        # frame_aligned_commands must raise ValueError (not OverflowError/TypeError) on bad fps or positions,
        # and reject tiny fps whose frame timestamp overflows to inf.
        for bad_fps in [10**400, "30", None, 1e-310]:
            with self.assertRaises(ValueError):
                frame_aligned_commands([100, 200], bad_fps)
        for bad_x in [math.nan, math.inf, -math.inf, True, 10**400, "100"]:
            with self.assertRaises(ValueError):
                frame_aligned_commands([100, bad_x], 30)

class CameraCommandRenderTest(unittest.TestCase):
    def test_commands_hit_every_intended_frame_in_real_ffmpeg(self):
        import shutil, tempfile, subprocess
        from pathlib import Path
        from spawn_clipper.camera_path import frame_aligned_commands
        if not shutil.which('ffmpeg'):
            self.skipTest('FFmpeg required')
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'commands.txt'
            p.write_text('\n'.join(frame_aligned_commands([100+4*i for i in range(60)],30))+'\n')
            def hashes(vf):
                raw=subprocess.check_output(['ffmpeg','-v','error','-f','lavfi','-i',
                    'testsrc2=s=640x360:r=30:d=2','-vf',vf,'-f','framemd5','-'])
                return [line.split(',')[-1].strip() for line in raw.decode().splitlines() if not line.startswith('#')]
            exact=hashes('crop=200:360:100+4*n:0')
            actual=hashes(f'sendcmd=f={p},crop@c=200:360:100:0')
            self.assertEqual(len(actual),60)
            self.assertEqual(actual,exact)

    def test_interpolation_between_extreme_boxes_stays_finite(self):
        boxes = [(-1e308, 0, 10, 10)] * 2 + [(1e308, 0, 10, 10)] * 2
        out = _interpolate_boxes(boxes)
        self.assertEqual(out[1][0], 0)
        self.assertTrue(all(abs(v) != float("inf") for box in out for v in box))
