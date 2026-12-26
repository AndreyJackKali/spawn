"""Offline, shot-local camera paths. Pure Python; no inference or network calls.

A face detector emits measurements every few frames. Applying its safe crop
boundary immediately produces a visible staircase even though the face stays
inside the frame. Interpolate those accepted measurements before constraining
a short, symmetric camera filter. This removes detector cadence without a
causal filter's extra tracking lag. Never filter across a scene boundary.
"""
from __future__ import annotations

import math
import re
from typing import Sequence

Box = tuple[float, float, float, float] | None
_SAFE_TARGET = re.compile(r"^[A-Za-z0-9_@.:-]+\Z")


def _finite_number(value: object) -> float | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    try:
        numeric = float(value)
    except OverflowError:
        return None
    return numeric if math.isfinite(numeric) else None


def _normalize_box(box: Box) -> Box:
    if not isinstance(box, (tuple, list)) or len(box) != 4:
        return None
    coords = [_finite_number(v) for v in box]
    if any(v is None for v in coords) or coords[2] <= 0 or coords[3] <= 0:  # type: ignore[operator]
        return None
    return (coords[0], coords[1], coords[2], coords[3])  # type: ignore[return-value]


def _interpolate_boxes(boxes: Sequence[Box]) -> list[Box]:
    """Interpolate sample-and-held accepted boxes, not rejected detections.

    Keep missing-data runs missing. A new scene is supplied in a separate call.
    The final held measurement is held, not extrapolated beyond evidence.
    """
    cleaned: list[Box] = [_normalize_box(box) for box in boxes]
    result = list(cleaned)
    start = 0
    while start < len(cleaned):
        if cleaned[start] is None:
            start += 1
            continue
        end = start + 1
        while end < len(cleaned) and cleaned[end] is not None:
            end += 1
        anchors = [start]
        anchors.extend(i for i in range(start + 1, end) if cleaned[i] != cleaned[i - 1])
        for left, right in zip(anchors, anchors[1:]):
            a, b = cleaned[left], cleaned[right]
            assert a is not None and b is not None
            for i in range(left + 1, right):
                t = (i - left) / (right - left)
                result[i] = tuple(x * (1 - t) + y * t for x, y in zip(a, b))
        start = end
    return result


def smooth_scene_camera(
    xs: Sequence[int], boxes: Sequence[Box], fps: float,
    crop_width: int, video_width: int,
) -> list[int]:
    """Smooth accepted camera positions, retaining interpolated face margins.

    The 400 ms full window is deliberately short: remove detection cadence,
    not turn a brisk subject move into a long camera drift. Composition aims
    for a smoothed 35%-face-width lateral margin; the raw safety bound retains
    a 10% margin when the crop can fit it. Source coordinates stay bounded.
    """
    fps_val = _finite_number(fps)
    crop_val = _finite_number(crop_width)
    video_val = _finite_number(video_width)
    if len(xs) != len(boxes) or not xs or fps_val is None or fps_val <= 0:
        return list(xs)
    if crop_val is None or video_val is None or crop_val <= 0 or video_val < crop_val:
        return list(xs)
    # Crop/video widths are pixel counts. A fractional width makes
    # max_x fractional, and rounding the clamped position can then
    # land past max_x, emitting a crop that extends beyond the
    # video's right edge. Integral floats keep working; a
    # fractional dimension falls back to the unsmoothed path like
    # the other dimension guards.
    if not crop_val.is_integer() or not video_val.is_integer():
        return list(xs)
    max_x = video_val - crop_val
    if not math.isfinite(max_x):
        return list(xs)
    xs_vals = [_finite_number(v) for v in xs]
    if any(v is None for v in xs_vals):
        return list(xs)
    # The 400 ms window is a time span, not a frame count: below
    # 2.5 fps the nearest neighbouring frame is already more than
    # 200 ms away, so forcing radius 1 blended positions seconds
    # apart (a 1 fps timelapse smoothed across a 2 s span). At high
    # frame rates it needs more frames: 48 at 240 fps, where a 30-frame
    # cap was a 250 ms window. The cap that stays covers 600 fps and only
    # guards against a misreported rate (variable-rate files can claim
    # 90000 fps), which would otherwise average a whole shot.
    radius = min(120, round(fps_val * 0.2))
    measurements = _interpolate_boxes(boxes)
    # Detector box size/centre also jitters. A padded corridor built directly
    # from those samples would reintroduce the steps after filtering the path.
    # Smooth composition bounds, then enforce a tighter unsmoothed face bound.
    composed = []
    for i, box in enumerate(measurements):
        if box is None:
            composed.append(None)
            continue
        left, right = i, i + 1
        while left > max(0, i-radius) and measurements[left-1] is not None:
            left -= 1
        while right < min(len(xs), i+radius+1) and measurements[right] is not None:
            right += 1
        nearby = [(j, measurements[j]) for j in range(left, right)]
        weights = [radius + 1 - abs(i-j) for j, _ in nearby]
        total_weight = sum(weights)
        composed.append(tuple(sum(b[k]*(w/total_weight) for (_, b), w in zip(nearby, weights))
                              for k in range(4)))
    result = []
    for i in range(len(xs)):
        weight = 0.0
        for j in range(max(0, i - radius), min(len(xs), i + radius + 1)):
            w = radius + 1 - abs(i - j)
            weight += w
        x = sum(xs_vals[j] * ((radius + 1 - abs(i - j)) / weight)  # type: ignore[operator]
                for j in range(max(0, i - radius), min(len(xs), i + radius + 1)))
        if not math.isfinite(x):
            return list(xs)
        # The integer crop position must stay inside every bound the
        # clamps below enforce: rounding the clamped float on its own
        # can cross a fractional bound (a left bound of 465.9 rounded
        # to 466, clipping the padded face edge the clamp preserved).
        lo_bound, hi_bound = 0.0, max_x
        box = composed[i]
        if box is not None:
            fx, _fy, fw, fh = box
            if all(math.isfinite(v) for v in box) and fw > 0 and fh > 0:
                pad = min(fw * .35, max(0, (crop_val - fw) / 2))
                left, right = fx - pad, fx + fw + pad
                if right - left <= crop_val:
                    x = min(max(x, right - crop_val), left)
                    lo_bound = max(lo_bound, right - crop_val)
                    hi_bound = min(hi_bound, left)
                else:
                    # A face larger than the available crop cannot be kept
                    # whole by horizontal motion; retain the existing centre.
                    x = fx + fw / 2 - crop_val / 2
        raw = measurements[i]
        if raw is not None and all(math.isfinite(v) for v in raw) and raw[2] > 0 and raw[3] > 0:
            fx, _fy, fw, _fh = raw
            # Do not sacrifice the observed face to make a smooth camera path.
            # The larger composition margin above handles headroom; this hard
            # bound only catches unusually fast movement or detector changes.
            pad = min(fw * .10, max(0, (crop_val-fw)/2))
            left, right = fx-pad, fx+fw+pad
            if right-left <= crop_val:
                x = min(max(x, right-crop_val), left)
                # After a fast move the composition interval above can miss
                # the raw interval, or share only a sub-pixel sliver with no
                # integer in it. The raw clamp wins then, so the integer pin
                # must use the raw interval alone, not an intersection that
                # skips the pin and rounds past the face.
                if math.ceil(max(lo_bound, right - crop_val)) > math.floor(min(hi_bound, left)):
                    lo_bound, hi_bound = 0.0, max_x
                lo_bound = max(lo_bound, right - crop_val)
                hi_bound = min(hi_bound, left)
            else:
                x = fx+fw/2-crop_val/2
        bounded = min(max(0, x), max_x)
        lo_int, hi_int = math.ceil(lo_bound), math.floor(hi_bound)
        # Only a position the clamps actually left inside the interval
        # is pinned to it; a centre-retained oversized face stays centred.
        result.append(
            min(max(round(bounded), lo_int), hi_int)
            if lo_int <= hi_int and lo_bound <= bounded <= hi_bound
            else round(bounded)
        )
    return result


def frame_aligned_commands(xs: Sequence[int], fps: float, target: str = "crop@c") -> list[str]:
    """Apply each change on its intended decoded frame, not one frame late.

    Rounding i/fps to four decimals can put a command after that frame's PTS
    (e.g. 0.0667 > 2/30). FFmpeg then applies it a frame late. Place changes
    halfway between the prior frame and the intended frame instead. This is
    safe for the engine's constant-rate per-scene crop stream and preserves
    de-duplication and the initial zero-time command.
    """
    fps_val = _finite_number(fps)
    if fps_val is None or fps_val <= 0:
        raise ValueError("Invalid camera frame rate")
    # "all" is FFmpeg sendcmd's broadcast target: it would apply the crop x
    # command to every filter in the graph, not only the crop instance.
    if not isinstance(target, str) or target == "all" or not _SAFE_TARGET.match(target):
        raise ValueError("Invalid camera command target")
    lines, previous = [], None
    for i, x in enumerate(xs):
        x_val = _finite_number(x)
        # A crop x is a pixel position: a fractional or scientific-notation
        # float would be emitted verbatim into the sendcmd line, where the
        # crop filter silently truncates it to a different frame position
        # than the trajectory recorded. Integral floats keep working and
        # normalize to int (so -0.0 is plain 0).
        if x_val is None or x_val < 0 or not x_val.is_integer():
            raise ValueError("Invalid camera position")
        x = int(x_val)
        if x != previous:
            timestamp = max(0.0, (i - .5) / fps_val)
            if not math.isfinite(timestamp):
                raise ValueError("Invalid camera frame rate")
            timestamp_text = f"{timestamp:.8f}"
            if i and not (i - 1) / fps_val < float(timestamp_text) < i / fps_val:
                # Eight decimals resolve 10 ns, so at fps >= 1e8 the
                # halfway timestamp rounds onto a neighbouring frame's
                # command time (at 1e9 fps every change formats as
                # 0.00000000) and FFmpeg applies the last position from
                # the first frame. Retry at float precision, and refuse
                # a frame rate whose interval even that cannot place
                # strictly between the prior frame and this one, like
                # the tiny-fps overflow above.
                timestamp_text = f"{timestamp:.17f}"
                if not (i - 1) / fps_val < float(timestamp_text) < i / fps_val:
                    raise ValueError("Invalid camera frame rate")
            lines.append(f"{timestamp_text} {target} x {x};")
            previous = x
    return lines
