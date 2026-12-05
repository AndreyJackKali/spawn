"""Run one OpenShorts clip-generator job in a fresh directory and exit.

URL ingest, social publishing, dubbing, and the commercial cloud/ tree are
refused. Rendering a vertical MP4 happens only when the request asks for it.
SPAWN does not ask for it.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse

import httpx

from spawn_clipper.importer import pinned_target
from spawn_clipper.policy import (
    DEFAULT_CAPTION_STYLE,
    OPENSHORTS_COMMIT,
    MAX_CAPTION_WORDS,
    MAX_CAPTION_WORD_TEXT,
    MAX_SUGGESTION_BYTES,
    PolicyError,
    assert_core_checkout,
    assert_direct_source_url,
    caption_word_text_units,
    refuse_publish_environment,
    suggestion_document,
    validate_caption_style,
    validate_caption_words,
    windows_from_transcript,
)
from spawn_clipper.transcript import normalize_transcript

CORE_ROOT = os.environ.get("OPENSHORTS_ROOT", "/opt/openshorts")
MAX_SHORTS_SCAN = 64


def run_job(job: dict) -> dict:
    refuse_publish_environment()
    if os.path.isdir(CORE_ROOT):
        assert_core_checkout(CORE_ROOT)
    work = tempfile.mkdtemp(prefix=f"spawn-clip-{job['job_id']}-")
    try:
        source = Path(work) / "source"
        _download(job["source_get_url"], source, job["source_bytes"], job["source_sha256"])
        _block_url_ingest()
        transcript, frame, _picked = _openshorts(source, job)
        clips = [] if job.get("analysis_protocol") else windows_from_transcript(
            transcript.get("segments") or [],
            int(job["duration_ms"]),
            int(job["max_clips"]),
        )
        moment, audio_left = "transcript_windows_no_llm", False
        # cv2 reports stored pixels; the crop is a share of the displayed picture.
        sample_aspect = _sample_aspect_ratio(source) if frame else 1.0
        for clip in clips:
            clip["aspect"] = job["aspect"]
            clip["captions"] = _captions_between(transcript, clip["in_ms"], clip["out_ms"])
            clip.setdefault("crop", _center_crop(frame, job["aspect"], sample_aspect))
            clip.setdefault("face_track", None)
        _attach_face_tracks(source, clips, frame, sample_aspect)
        if job.get("render_clips"):
            _render(source, clips, job, work)
        else:
            for clip in clips:
                clip["rendered_object"] = None
        document = suggestion_document(
            job,
            transcript,
            clips,
            moment=moment,
            audio_left_infra=audio_left,
            frame=frame,
        )
        body = _canonical_bytes(document)
        if job.get("analysis_protocol") and len(body) > MAX_SUGGESTION_BYTES:
            raise PolicyError("SUGGESTION_TOO_LARGE")
        _put(job["suggestion_put_url"], body, "application/json")
        return {
            "state": "succeeded",
            "suggestion_sha256": hashlib.sha256(body).hexdigest(),
            "openshorts_commit": OPENSHORTS_COMMIT,
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _canonical_bytes(document: dict) -> bytes:
    import json

    return json.dumps(document, separators=(",", ":"), sort_keys=True).encode("utf-8")


def _download(url: str, dest: Path, expected_bytes: int, expected_sha: str) -> None:
    assert_direct_source_url(url)
    try:
        target, host = pinned_target(url)
    except PolicyError as error:
        raise PolicyError("SOURCE_FETCH_FAILED") from error
    digest = hashlib.sha256()
    count = 0
    try:
        with httpx.Client(follow_redirects=False, timeout=120.0, trust_env=False) as client:
            request = client.build_request(
                "GET",
                target,
                headers={"host": host},
                extensions={"sni_hostname": host},
            )
            response = None
            try:
                response = client.send(request, stream=True)
                if response.status_code != 200:
                    raise PolicyError("SOURCE_FETCH_FAILED")
                with dest.open("wb") as handle:
                    for chunk in response.iter_bytes():
                        count += len(chunk)
                        if count > expected_bytes:
                            raise PolicyError("SOURCE_TOO_LARGE")
                        digest.update(chunk)
                        handle.write(chunk)
            finally:
                if response is not None:
                    response.close()
    except httpx.HTTPError as error:
        raise PolicyError("SOURCE_FETCH_FAILED") from error
    if count != expected_bytes or digest.hexdigest() != expected_sha:
        raise PolicyError("SOURCE_DIGEST_MISMATCH")


def _put(url: str, body: bytes, content_type: str) -> None:
    assert_direct_source_url(url)
    try:
        target, host = pinned_target(url)
    except PolicyError as error:
        raise PolicyError("SUGGESTION_UPLOAD_FAILED") from error
    try:
        with httpx.Client(follow_redirects=False, timeout=120.0, trust_env=False) as client:
            request = client.build_request(
                "PUT",
                target,
                content=body,
                headers={"content-type": content_type, "host": host},
                extensions={"sni_hostname": host},
            )
            response = client.send(request)
    except httpx.HTTPError as error:
        raise PolicyError("SUGGESTION_UPLOAD_FAILED") from error
    if response.status_code not in (200, 201, 204):
        raise PolicyError("SUGGESTION_UPLOAD_FAILED")


def _block_url_ingest() -> None:
    try:
        import yt_dlp
    except ImportError:
        return

    def blocked(*_args, **_kwargs):
        raise PolicyError("URL_INGEST_DISABLED")

    yt_dlp.YoutubeDL = blocked


def _openshorts(source: Path, job: dict):
    """Transcribe with OpenShorts and optionally let its moment picker choose clips."""
    if CORE_ROOT not in sys.path:
        sys.path.insert(0, CORE_ROOT)
    os.environ.setdefault("BILLING_ENABLED", "0")
    os.environ.setdefault("ENABLE_URL_INGEST", "0")
    import main  # OpenShorts MIT core, pinned in the image.

    _block_url_ingest()
    main.download_youtube_video = _blocked
    if hasattr(main, "_download_youtube_video"):
        main._download_youtube_video = _blocked
    transcript_raw = main.transcribe_video(str(source))
    transcript = (
        normalize_transcript(transcript_raw, int(job["duration_ms"]), _transcript_words)
        if job.get("analysis_protocol") == "spawn.clip-transcript.v2"
        else _transcript(transcript_raw, int(job["duration_ms"]))
    )
    frame = _frame(source)
    # Moment picking stays on SPAWN's OpenRouter call. This process does not
    # receive a Gemini or OpenRouter key.
    return transcript, frame, None


def _blocked(*_args, **_kwargs):
    raise PolicyError("URL_INGEST_DISABLED")


def _seconds_to_ms(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        seconds = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(seconds):
        return None
    scaled = seconds * 1000
    if not math.isfinite(scaled):
        return None
    return int(round(scaled))


def _coerce_ms(value: object) -> int | None:
    if value is None:
        return 0
    if isinstance(value, bool):
        return None
    try:
        numeric = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(numeric):
        return None
    return int(numeric)


def _transcript(raw: object, duration_ms: int) -> dict:
    payload = raw if isinstance(raw, dict) else {}
    raw_segments = payload.get("segments")
    segment_list = raw_segments if isinstance(raw_segments, list) else []
    segments = []
    for segment in segment_list[:512]:
        if not isinstance(segment, dict):
            continue
        start = _seconds_to_ms(segment.get("start", 0))
        end = _seconds_to_ms(segment.get("end", 0))
        if start is None or end is None:
            continue
        raw_text = segment.get("text")
        if not isinstance(raw_text, str):
            continue
        text = raw_text.strip()
        if text and 0 <= start < end <= duration_ms:
            normalized = {"start_ms": start, "end_ms": end, "text": text[:500]}
            words = _transcript_words(segment.get("words"), start, end)
            if words:
                normalized["words"] = words
            segments.append(normalized)
    # Match normalize_transcript (transcript.py): segment order from the
    # transcriber is not guaranteed chronological, and window/caption
    # planning downstream assumes it is.
    segments.sort(key=lambda segment: (segment["start_ms"], segment["end_ms"]))
    raw_language = payload.get("language")
    trimmed_language = raw_language.strip() if isinstance(raw_language, str) else ""
    language = trimmed_language[:32] if trimmed_language else "unknown"
    return {"language": language, "segments": segments[:512]}


def _transcript_words(raw: object, start: int, end: int) -> list[dict]:
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_CAPTION_WORDS:
        return []
    words = []
    previous_end = start
    for word in raw:
        if not isinstance(word, dict) or not isinstance(word.get("word"), str):
            return []
        if "start" not in word or "end" not in word:
            return []
        word_start = _seconds_to_ms(word["start"])
        word_end = _seconds_to_ms(word["end"])
        if word_start is None or word_end is None:
            return []
        text = word["word"].strip()
        if not text or caption_word_text_units(text) > MAX_CAPTION_WORD_TEXT or not previous_end <= word_start < word_end <= end:
            return []
        words.append({"start_ms": word_start, "end_ms": word_end, "text": text})
        previous_end = word_end
    return words


def _frame(source: Path) -> dict | None:
    try:
        import cv2
    except ImportError:
        return None
    capture = cv2.VideoCapture(str(source))
    try:
        width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    finally:
        capture.release()
    if width <= 0 or height <= 0:
        return None
    return {"width": width, "height": height}


def _sample_aspect_ratio(source: Path) -> float:
    """Width/height of one pixel of the decoded frame; 1.0 when the source does not say.

    Read JSON, as ``_probe_size`` does: for a stream with side data the CSV
    writer appends a section separator, so an MPEG-2 (HDV, XDCAM) stream, which
    carries CPB properties, printed ``4:3,`` and was read as square pixels.
    The frame is measured after its display matrix, so a 90/270-degree source's
    pixels stand on end and the stored ratio inverts.
    """
    probe = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=sample_aspect_ratio:stream_side_data_list", "-of", "json",
            "-protocol_whitelist", "file,pipe", str(source),
        ],
        capture_output=True, text=True, check=False,
    )
    try:
        stream = json.loads(probe.stdout)["streams"][0]
        num, den = (int(part) for part in stream["sample_aspect_ratio"].split(":"))
        rotations = [float(side_data["rotation"]) for side_data in stream.get("side_data_list", []) if "rotation" in side_data]
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        return 1.0
    if num <= 0 or den <= 0:
        return 1.0
    if any(abs(abs(rotation) % 180 - 90) < 1 for rotation in rotations):
        num, den = den, num
    return num / den


def _from_shorts(shorts: list, transcript: dict, job: dict, frame: dict | None) -> list[dict]:
    if not isinstance(shorts, list):
        return []
    clips = []
    duration = int(job["duration_ms"])
    max_clips = int(job["max_clips"])
    if max_clips <= 0:
        return []
    scan_limit = min(MAX_SHORTS_SCAN, max_clips * 8)
    for short in shorts[:scan_limit]:
        if len(clips) >= max_clips:
            break
        if not isinstance(short, dict):
            continue
        start = _seconds_to_ms(short.get("start", 0))
        end = _seconds_to_ms(short.get("end", 0))
        if start is None or end is None:
            continue
        end = min(end, start + 60_000, duration)
        # A render clip must span at least one second (parse_render_request
        # and windows_from_transcript enforce the same floor); a shorter
        # suggestion, including one clamped at the source tail, can never
        # be rendered and only consumes a max_clips slot.
        if start < 0 or end - start < 1000:
            continue
        title = short.get("title") or short.get("hook")
        clips.append(
            {
                "in_ms": start,
                "out_ms": end,
                "title": str(title)[:120] if title else None,
                "captions": _captions_between(transcript, start, end),
                "crop": _center_crop(frame, job["aspect"]),
                "face_track": None,
            }
        )
    return clips


def _captions_between(transcript: dict, start: int, end: int) -> list[dict]:
    captions = []
    for segment in transcript.get("segments") or []:
        if segment["end_ms"] <= start or segment["start_ms"] >= end:
            continue
        captions.append(
            {
                "start_ms": max(segment["start_ms"], start),
                "end_ms": min(segment["end_ms"], end),
                "text": segment["text"],
            }
        )
        if len(captions) >= 32:
            break
    return captions


def _attach_face_tracks(source: Path, clips: list[dict], frame: dict | None, sample_aspect: float = 1.0) -> None:
    """Best-effort MediaPipe sample. A missing model does not fail the suggestion."""
    if not frame:
        return
    try:
        import cv2
        import main
    except ImportError:
        return
    capture = cv2.VideoCapture(str(source))
    try:
        fps = capture.get(cv2.CAP_PROP_FPS) or 30
        width = frame["width"]
        height = frame["height"]
        for clip in clips:
            midpoint = (clip["in_ms"] + clip["out_ms"]) / 2000
            capture.set(cv2.CAP_PROP_POS_FRAMES, int(midpoint * fps))
            ok, image = capture.read()
            if not ok:
                continue
            candidates = main.detect_face_candidates(image) or []
            if not candidates:
                continue
            box = max(candidates, key=lambda item: item.get("score") or 0)["box"]
            x, y, w, h = box
            track = {
                "t_ms": int((clip["in_ms"] + clip["out_ms"]) / 2),
                "x": max(0, min(1, x / width)),
                "y": max(0, min(1, y / height)),
                "width": max(0, min(1, w / width)),
                "height": max(0, min(1, h / height)),
            }
            clip["face_track"] = [track]
            if clip["aspect"] == "9:16":
                clip["crop"] = _crop_around(track, width * sample_aspect / height)
    except Exception:
        return
    finally:
        capture.release()


def _crop_around(face: dict, frame_aspect: float) -> dict:
    norm_w = min(1.0, (9 / 16) / frame_aspect)
    center = face["x"] + face["width"] / 2
    x = min(max(0.0, center - norm_w / 2), 1 - norm_w)
    return {"x": x, "y": 0, "width": norm_w, "height": 1}


def _center_crop(frame: dict | None, aspect: str, sample_aspect: float = 1.0) -> dict | None:
    if aspect != "9:16" or not frame:
        return {"x": 0, "y": 0, "width": 1, "height": 1} if aspect == "16:9" else None
    # A 9:16 window of the picture as displayed, not of its stored pixel grid.
    ratio = frame["width"] * sample_aspect / frame["height"]
    width = min(1.0, (9 / 16) / ratio)
    return {"x": (1 - width) / 2, "y": 0, "width": width, "height": 1}


def _render(source: Path, clips: list[dict], job: dict, work: str) -> None:
    """Optional vertical renders. SPAWN leaves render_clips false."""
    if CORE_ROOT not in sys.path:
        sys.path.insert(0, CORE_ROOT)
    import main

    urls = job.get("clip_put_urls") or []
    for index, clip in enumerate(clips):
        cut = Path(work) / f"cut-{index}.mp4"
        rendered = Path(work) / f"vertical-{index}.mp4"
        start = clip["in_ms"] / 1000
        end = clip["out_ms"] / 1000
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-ss",
                f"{start:.3f}",
                "-to",
                f"{end:.3f}",
                "-protocol_whitelist",
                "file,pipe",
                "-i",
                str(source),
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-c:a",
                "aac",
                str(cut),
            ],
            check=True,
            capture_output=True,
        )
        aspect = 9 / 16 if job["aspect"] == "9:16" else 16 / 9
        main.process_video_to_vertical(str(cut), str(rendered), aspect_ratio=aspect, watermark=False)
        body = rendered.read_bytes()
        if len(body) > 64 * 1024 * 1024:
            raise PolicyError("RENDER_TOO_LARGE")
        _put(urls[index], body, "video/mp4")
        clip["rendered_object"] = {"bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()}


def host_of(url: str) -> str:
    return (urlparse(url).hostname or "").lower()


def render_chosen(job: dict, on_clip=None) -> dict:
    """Cut the owner's chosen ranges to private 9:16 MP4s. No moment picker and no publish.

    ``on_clip`` is called with each finished clip's record right after its
    upload, so a status poll can see real progress while later clips are
    still rendering.
    """
    refuse_publish_environment()
    work = tempfile.mkdtemp(prefix=f"spawn-render-{job['job_id']}-")
    try:
        source = Path(work) / "source"
        _download(job["source_get_url"], source, job["source_bytes"], job["source_sha256"])
        _block_url_ingest()
        width, height = _probe_size(source)
        renders = []
        for index, clip in enumerate(job["clips"]):
            output = Path(work) / f"clip-{index}.mp4"
            _encode_vertical(source, output, clip, width, height)
            body = output.read_bytes()
            if len(body) > 64 * 1024 * 1024:
                raise PolicyError("RENDER_TOO_LARGE")
            _put(clip["put_url"], body, "video/mp4")
            record = {
                "index": index,
                "bytes": len(body),
                "sha256": hashlib.sha256(body).hexdigest(),
                **({"edit_manifest_sha256": clip["edit_manifest"]["sha256"]} if "edit_manifest" in clip else {}),
            }
            renders.append(record)
            if on_clip is not None:
                # Report the finished clip now: the status view is the only
                # progress channel, and a later clip may still fail.
                on_clip(record)
        manifest = json.dumps(renders, separators=(",", ":"), sort_keys=True).encode()
        return {
            "suggestion_sha256": hashlib.sha256(manifest).hexdigest(),
            "renders": renders,
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _probe_size(source: Path) -> tuple[int, int]:
    """Size of the frames ffmpeg actually decodes, for the normalized crop.

    Read JSON rather than CSV: a stream with side data (a phone recording
    carries a Display Matrix) makes the CSV writer append a section separator,
    so ``1920x1080`` arrives as ``1920x1080x``. ffmpeg applies the display
    matrix before any ``-vf`` filter, so a 90/270-degree source decodes to its
    displayed width and height, swapped from the stored ones.

    Select the whole ``stream_side_data_list`` section rather than its
    ``rotation`` field: ffprobe only gave ``stream_side_data`` a selectable
    name in 5.x, and the render image installs 4.4, which rejects the whole
    ``-show_entries`` value and fails every render.
    """
    probe = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height:stream_side_data_list",
            "-of", "json", "-protocol_whitelist", "file,pipe", str(source),
        ],
        capture_output=True, text=True, check=False,
    )
    if probe.returncode != 0:
        raise PolicyError("RENDER_FAILED")
    try:
        parsed = json.loads(probe.stdout)
        if not isinstance(parsed, dict):
            raise PolicyError("RENDER_FAILED")
        streams = parsed.get("streams")
        if not isinstance(streams, list) or not streams or not isinstance(streams[0], dict):
            raise PolicyError("RENDER_FAILED")
        stream = streams[0]
        raw_width, raw_height = stream["width"], stream["height"]
        if isinstance(raw_width, bool) or isinstance(raw_height, bool):
            raise PolicyError("RENDER_FAILED")
        width, height = int(raw_width), int(raw_height)
        side_data_list = stream.get("side_data_list")
        if side_data_list is None:
            side_data_list = []
        if not isinstance(side_data_list, list):
            raise PolicyError("RENDER_FAILED")
        rotations: list[float] = []
        for side_data in side_data_list:
            if not isinstance(side_data, dict):
                raise PolicyError("RENDER_FAILED")
            if "rotation" in side_data and side_data["rotation"] is not None:
                raw_rotation = side_data["rotation"]
                if isinstance(raw_rotation, bool):
                    raise PolicyError("RENDER_FAILED")
                rotation = float(raw_rotation)
                if not math.isfinite(rotation):
                    raise PolicyError("RENDER_FAILED")
                rotations.append(rotation)
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError) as error:
        if isinstance(error, PolicyError):
            raise
        raise PolicyError("RENDER_FAILED") from error
    if width <= 0 or height <= 0:
        raise PolicyError("RENDER_FAILED")
    # A 90- or 270-degree display matrix swaps the axes of the decoded frame.
    if any(abs(abs(rotation) % 180 - 90) < 1 for rotation in rotations):
        width, height = height, width
    return width, height


def _encode_vertical(source: Path, output: Path, clip: dict, width: int, height: int) -> None:
    if "edit_manifest" in clip:
        from spawn_clipper.edit_plan import compiled_render_clip

        clip = compiled_render_clip(clip)
    framing = clip.get("framing", "manual")
    crop = clip.get("crop") or {"x": 0.3, "y": 0, "width": 0.4, "height": 1}
    x = max(0, min(width - 2, int(crop["x"] * width)))
    y = max(0, min(height - 2, int(crop["y"] * height)))
    w = max(2, min(width - x, int(crop["width"] * width)))
    h = max(2, min(height - y, int(crop["height"] * height)))
    captions = Path(output).with_suffix(".ass")
    captions.write_text(_ass(
        clip.get("captions") or [], clip.get("caption_words"),
        duration_ms=clip["out_ms"] - clip["in_ms"],
        caption_style=clip.get("caption_style"),
    ), encoding="utf-8")
    start = clip["in_ms"] / 1000
    end = clip["out_ms"] / 1000
    if framing in ("auto", "contain"):
        from spawn_clipper.framing import reframe_clip
        # Cut exactly once, then track the complete reviewed clip. Caption
        # timestamps stay relative to that cut, not the original source. Keep
        # the first audio stream only, as the importer does: `0:a` maps every
        # one, so a recorder's or a dual-language file's tracks all reached
        # the clip.
        cut = Path(output).with_suffix(".cut.mp4")
        reframed = Path(output).with_suffix(".framed.mp4")
        try:
            # Every encode pins 8-bit 4:2:0: libx264 otherwise keeps a 10-bit or
            # 4:2:2/4:4:4 source's format and delivers High 10, High 4:2:2 or
            # High 4:4:4 clips, which browsers, phones and social platforms do
            # not decode. Colour tags (HDR transfer, primaries) are kept.
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-ss", f"{start:.3f}",
                "-t", f"{end - start:.3f}", "-protocol_whitelist", "file,pipe", "-i", str(source),
                "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264",
                "-preset", "veryfast", "-pix_fmt", "yuv420p", "-crf", "18", "-c:a", "aac", str(cut),
            ], check=True, capture_output=True, timeout=180)
            actual = reframe_clip(cut, reframed, CORE_ROOT, framing)
            print(f"SPAWN clip framing: {actual}", flush=True)
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", str(reframed),
                "-vf", f"subtitles={captions},setsar=1", "-map", "0:v:0", "-map", "0:a:0?",
                "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-crf", "20",
                "-maxrate", "6M", "-bufsize", "12M", "-c:a", "aac",
                "-movflags", "+faststart", str(output),
            ], check=True, capture_output=True, timeout=180)
        finally:
            cut.unlink(missing_ok=True)
            reframed.unlink(missing_ok=True)
        return
    # Like the contain path, deliver square pixels: the crop's share of the
    # picture fills a true 9:16 frame even when the source stores wide pixels.
    # Map the stream _probe_size measured and the first audio stream, as the
    # contain path does, rather than ffmpeg's own picks.
    subprocess.run(
        [
            "ffmpeg", "-y", "-ss", f"{start:.3f}", "-to", f"{end:.3f}", "-protocol_whitelist", "file,pipe", "-i", str(source),
            "-map", "0:v:0", "-map", "0:a:0?",
            "-vf", f"crop={w}:{h}:{x}:{y},scale=720:1280,setsar=1,subtitles={captions}",
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", str(output),
        ],
        check=True, capture_output=True,
    )


def _ass(captions: list, caption_words: list | None = None, *, duration_ms: int = 60_000,
         caption_style: dict | None = None) -> str:
    style = validate_caption_style(caption_style) if caption_style is not None else DEFAULT_CAPTION_STYLE
    font_name = _CAPTION_FONTS[style["font"]][0]
    foreground = _ass_color(style["text_color"])
    outline = _ass_color(style["outline_color"])
    lines = [
        "[Script Info]", "ScriptType: v4.00+", "PlayResX: 720", "PlayResY: 1280",
        "ScaledBorderAndShadow: yes", "WrapStyle: 2", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        "Style: Default,Arial,42,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,40,40,80,1",
        f"Style: Karaoke,{font_name},{style['font_size']},&H00{foreground},&H00{outline},&H80{outline},-1,0,0,0,100,100,0,0,1,{style['outline_width']},{style['shadow']},5,44,44,0,1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    if not style["enabled"]:
        return "\n".join(lines) + "\n"
    if caption_words and _words_match_captions(captions, caption_words, duration_ms):
        lines.extend(_karaoke_events(caption_words, style, duration_ms=duration_ms))
        return "\n".join(lines) + "\n"
    sentence_captions = []
    for caption in captions[:32]:
        if not isinstance(caption, dict):
            continue
        text = _ass_literal(str(caption.get("text") or "")[:240])
        if not text:
            continue
        raw_start = _coerce_ms(caption.get("from_ms"))
        raw_end = _coerce_ms(caption.get("to_ms"))
        if raw_start is None or raw_end is None:
            continue
        start = max(0, raw_start)
        end = min(duration_ms, raw_end)
        if end <= start:
            continue
        sentence_captions.append((text, start, end))
    # Adjacent sentence captions can overlap after centisecond
    # rounding/clamping just like karaoke intervals, so resolve
    # non-overlapping captions together. Captions that overlap in ms
    # (validate_captions allows them) keep their independent intervals,
    # as do more captions than centiseconds in the clip. Dense captions
    # are not coalesced either (coalesce=False), since merging sentence
    # captions would drop caption text.
    order = sorted(range(len(sentence_captions)), key=lambda index: sentence_captions[index][1])
    sorted_intervals = [(sentence_captions[index][1], sentence_captions[index][2]) for index in order]
    if len(sorted_intervals) <= max(1, duration_ms // 10) and all(
        sorted_intervals[index][1] <= sorted_intervals[index + 1][0]
        for index in range(len(sorted_intervals) - 1)
    ):
        intervals = [None] * len(sentence_captions)
        for index, interval in zip(order, _ass_intervals(sorted_intervals, duration_ms, coalesce=False)):
            intervals[index] = interval
    else:
        intervals = [_ass_interval(start, end, duration_ms) for _, start, end in sentence_captions]
    for (text, start, end), (start_text, end_text) in zip(sentence_captions, intervals):
        if caption_style is None:
            # Historical, sentence-only requests retain their original appearance.
            lines.append(f"Dialogue: 0,{start_text},{end_text},Default,,0,0,0,,{{\\q0}}{text}")
        else:
            # Style sentence captions honestly; never invent word timing.
            group = [{"text": word} for word in text.split()]
            font_size, line_break = _group_layout(group, style)
            x, y = _group_position(group, style, font_size, line_break)
            texts = [_display_word(word["text"], style) for word in group]
            text = " ".join(texts) if line_break is None else " ".join(texts[:line_break]) + r"\N" + " ".join(texts[line_break:])
            tags = _entrance_tags(style, x, y, 0)
            lines.append(f"Dialogue: 0,{start_text},{end_text},Karaoke,,0,0,0,,{{\\an5\\q2\\fs{font_size}{tags}}}{text}")
    return "\n".join(lines) + "\n"


def _ass_literal(text: str) -> str:
    text = " ".join(text.split())
    # Non-whitespace controls (NUL, BEL, DEL, ...) survive split() and would
    # be written raw into the .ass file, where a NUL can truncate parsing.
    text = "".join(ch for ch in text if unicodedata.category(ch) != "Cc")
    return text.translate(str.maketrans({"\\": "＼", "{": "｛", "}": "｝"}))


def _words_match_captions(captions: list, words: list, duration_ms: int) -> bool:
    if not isinstance(captions, list):
        return False
    try:
        validate_caption_words(words, duration_ms)
    except PolicyError:
        return False
    normalize = lambda text: " ".join(unicodedata.normalize("NFKC", text).lower().split())
    parts = []
    for caption in captions[:32]:
        if not isinstance(caption, dict):
            continue
        raw_text = caption.get("text")
        if isinstance(raw_text, str):
            parts.append(raw_text)
    caption_text = " ".join(parts)
    return normalize(caption_text) == normalize(" ".join(word["text"] for word in words))


_CAPTION_FONTS = {
    "sans": ("DejaVu Sans", "DejaVuSans-Bold.ttf"),
    "condensed": ("DejaVu Sans Condensed", "DejaVuSansCondensed-Bold.ttf"),
    "mono": ("DejaVu Sans Mono", "DejaVuSansMono-Bold.ttf"),
}


def _ass_color(hex_color: str) -> str:
    return hex_color[5:7] + hex_color[3:5] + hex_color[1:3]


def _display_word(text: str, style: dict) -> str:
    return _ass_literal(text.upper() if style["uppercase"] else text)


@lru_cache(maxsize=384)
def _caption_font(size: int, family: str = "sans"):
    from PIL import ImageFont

    return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/" + _CAPTION_FONTS[family][1], size)


def _group_layout(group: list[dict], style: dict = DEFAULT_CAPTION_STYLE) -> tuple[int, int | None]:
    texts = [_display_word(word["text"], style) for word in group]
    size = style["font_size"]
    font = _caption_font(size, style["font"])
    if font.getlength(" ".join(texts)) <= 620:
        return size, None
    breaks = list(range(1, len(texts))) or [None]
    def width(at, face):
        rows = [" ".join(texts)] if at is None else [" ".join(texts[:at]), " ".join(texts[at:])]
        return max(face.getlength(row) for row in rows)
    split = min(breaks, key=lambda at: width(at, font))
    # Legacy sentence captions may contain a single 240-character URL/token.
    # Keep fitting below the normal word size floor rather than place it offscreen.
    while size > 1 and width(split, _caption_font(size, style["font"])) > 620:
        size -= 1
    return size, split


def _group_position(group: list[dict], style: dict, size: int, split: int | None) -> tuple[float, float]:
    """Clamp the complete text block, including its entrance, inside safe margins."""
    texts = [_display_word(word["text"], style) for word in group]
    rows = [" ".join(texts)] if split is None else [" ".join(texts[:split]), " ".join(texts[split:])]
    face = _caption_font(size, style["font"])
    half_width = max(face.getlength(row) for row in rows) / 2
    half_height = sum(face.getmetrics()) * len(rows) / 2
    edge = style["outline_width"] + style["shadow"]
    x_margin, y_margin = 36 + edge + half_width, 96 + edge + half_height
    x = max(x_margin, min(720 - x_margin, style["x_pct"] * 7.2))
    rise = 24 if style["animation"] == "rise" else 0
    y = max(y_margin, min(1280 - y_margin - rise, style["y_pct"] * 12.8))
    return round(x, 2), round(y, 2)


def _entrance_tags(style: dict, x: float, y: float, elapsed: int) -> str:
    duration = style["animation_ms"]
    position = f"\\pos({x:g},{y:g})"
    if style["animation"] == "none" or elapsed >= duration:
        return position
    remaining = duration - elapsed
    progress = elapsed / duration
    # Each ASS event begins on a word boundary. Continue the group animation
    # from its elapsed position; do not restart or compress it into one word.
    if style["animation"] == "pop":
        scale = 92 + 8 * progress
        return position + f"\\fscx{scale:g}\\fscy{scale:g}\\t(0,{remaining},\\fscx100\\fscy100)"
    if style["animation"] == "fade":
        alpha = round(255 * (1 - progress))
        shadow_alpha = 128 + round(127 * (1 - progress))
        return position + (
            f"\\1a&H{alpha:02X}&\\3a&H{alpha:02X}&\\4a&H{shadow_alpha:02X}&"
            f"\\t(0,{remaining},\\1a&H00&\\3a&H00&\\4a&H80&)"
        )
    offset = 24 * (1 - progress)
    return f"\\move({x:g},{y + offset:g},{x:g},{y:g},0,{remaining})"


def _karaoke_events(words: list[dict], style: dict = DEFAULT_CAPTION_STYLE, *, duration_ms: int) -> list[str]:
    groups: list[list[dict]] = []
    for word in words:
        if not groups or len(groups[-1]) == style["words_per_group"] or word["from_ms"] - groups[-1][-1]["to_ms"] > 350:
            groups.append([])
        groups[-1].append(word)
    boundaries_by_group = [
        sorted({word[key] for word in group for key in ("from_ms", "to_ms")}) for group in groups
    ]
    # Resolve every boundary interval together, across groups too:
    # formatting adjacent intervals independently can make them overlap
    # after centisecond rounding/clamping (987-996 ms and 996-1000 ms in
    # a 1 s clip both became 0.99-1.00), so clamp/shift neighbours apart.
    intervals = iter(_ass_intervals(
        [(start, end) for boundaries in boundaries_by_group
         for start, end in zip(boundaries, boundaries[1:])],
        duration_ms,
    ))
    lines = []
    for group, boundaries in zip(groups, boundaries_by_group):
        font_size, line_break = _group_layout(group, style)
        x, y = _group_position(group, style, font_size, line_break)
        for start, end in zip(boundaries, boundaries[1:]):
            interval = next(intervals)
            if interval is None:
                # More boundary intervals than centiseconds in the clip:
                # this state was merged into the previous event, as ASS
                # cannot represent it separately without overlapping.
                continue
            start_text, end_text = interval
            elapsed = start - group[0]["from_ms"]
            entrance = _entrance_tags(style, x, y, elapsed)
            text = f"{{\\an5\\q2\\fs{font_size}{entrance}}}"
            for index, word in enumerate(group):
                if index:
                    text += r"\N" if index == line_break else " "
                color = _ass_color(style["highlight_color"] if word["from_ms"] <= start < word["to_ms"] else style["text_color"])
                text += f"{{\\c&H{color}&}}" + _display_word(word["text"], style)
            lines.append(f"Dialogue: 0,{start_text},{end_text},Karaoke,,0,0,0,,{text}")
    return lines


def _ass_time(ms: object) -> str:
    value = max(0, int(ms or 0))
    # ASS timestamps carry centiseconds. Round to the nearest one instead of
    # truncating, so a caption shorter than 10 ms does not collapse to a
    # zero-length Dialogue event.
    return _format_ass_centiseconds((value + 5) // 10)


def _ass_interval(start_ms: int, end_ms: int, duration_ms: int) -> tuple[str, str]:
    start, end = _ass_interval_centiseconds(start_ms, end_ms, duration_ms)
    return _format_ass_centiseconds(start), _format_ass_centiseconds(end)


def _ass_interval_centiseconds(start_ms: int, end_ms: int, duration_ms: int) -> tuple[int, int]:
    # Rounding each endpoint independently can still collapse a
    # positive-duration caption (e.g. 1-4 ms or 6-14 ms) to equal
    # centiseconds, so extend the end by one centisecond in that case.
    # Constrain both ends to the clip boundary too: a caption starting
    # in the final 5 ms would otherwise round to an interval entirely
    # past the clip end (996-1000 ms in a 1 s clip -> 1.00-1.01).
    limit = max(1, duration_ms // 10)
    start = min((max(0, start_ms) + 5) // 10, limit - 1)
    end = min(max((max(0, end_ms) + 5) // 10, start + 1), limit)
    return start, end


def _ass_intervals(
    intervals_ms: list[tuple[int, int]], duration_ms: int, *, coalesce: bool = True
) -> list[tuple[str, str] | None]:
    """Format sorted, non-overlapping ms intervals as ASS intervals.

    Intervals that are representable on their own -- at least 10 ms, or
    already disjoint from their neighbours after centisecond rounding --
    are anchored at their _ass_interval centiseconds and never moved by
    neighbouring states, unless another long interval's centiseconds
    overlap theirs (possible at the clip tail, across a short separator),
    in which case neither is anchored. The remaining intervals are
    resolved in the segments between anchored intervals: a consecutive
    subset that has
    more states than centiseconds in its local time window
    [floor(start / 10), ceil(end / 10)) is coalesced by merging its
    shortest adjacent states (merged entries return None), so a dense
    cluster cannot repack its way into a following anchored cue. Each
    segment is then clamped/shifted apart within its bounds (forward
    pass, then backward from the segment end), so 987-996 ms and
    996-1000 ms in a 1 s clip become 0.98-0.99 and 0.99-1.00 instead of
    both 0.99-1.00. With coalesce=False (sentence captions, where merging
    would drop text) a segment that would need coalescing keeps its
    independent _ass_interval centiseconds instead.
    """
    limit = max(1, duration_ms // 10)
    desired = [_ass_interval_centiseconds(start, end, duration_ms) for start, end in intervals_ms]
    anchored = []
    for index, (start, end) in enumerate(intervals_ms):
        neighbours = [other for other in (index - 1, index + 1) if 0 <= other < len(intervals_ms)]
        disjoint = all(
            desired[index][1] <= desired[other][0] or desired[other][1] <= desired[index][0]
            for other in neighbours
        )
        # Two long intervals can still overlap after rounding when both
        # are clamped at the clip end, even when a short interval
        # separates them in ms (1985-2005 and 2008-2018 ms in a 2018 ms
        # clip both reach 2.01 s); neither is anchored then, so the
        # segment resolver shrinks/shifts them apart instead. Check
        # every other long interval, not only the immediate neighbours,
        # so retained anchors are pairwise disjoint.
        long_overlap = any(
            intervals_ms[other][1] - intervals_ms[other][0] >= 10
            and desired[index][0] < desired[other][1]
            and desired[other][0] < desired[index][1]
            for other in range(len(intervals_ms))
            if other != index
        )
        anchored.append(disjoint or (end - start >= 10 and not long_overlap))
    resolved: list[tuple[int, int] | None] = [
        desired[index] if anchored[index] else None for index in range(len(intervals_ms))
    ]
    index = 0
    while index < len(intervals_ms):
        if anchored[index]:
            index += 1
            continue
        segment_end = index
        while segment_end < len(intervals_ms) and not anchored[segment_end]:
            segment_end += 1
        lower = desired[index - 1][1] if index else 0
        upper = min(
            desired[segment_end][0] if segment_end < len(intervals_ms) else limit,
            -(-intervals_ms[segment_end - 1][1] // 10),
            limit,
        )
        spans = [[start, end] for start, end in intervals_ms[index:segment_end]]
        kept = list(range(index, segment_end))
        fallback = False
        while spans:
            subset = _dense_subset(spans, lower, upper)
            if subset is None:
                break
            if not coalesce:
                # Keep every caption's text: fall back to independent
                # intervals for this segment rather than merging.
                fallback = True
                break
            first, last = subset
            if first == last:
                # No centisecond slot for this state between its
                # anchored neighbours; coalesce it into them.
                del kept[first], spans[first]
                continue
            merge = min(range(first, last), key=lambda i: spans[i + 1][1] - spans[i][0])
            spans[merge][1] = spans[merge + 1][1]
            del kept[merge + 1], spans[merge + 1]
        if fallback:
            for kept_index in range(index, segment_end):
                resolved[kept_index] = desired[kept_index]
            index = segment_end
            continue
        segment = [list(_ass_interval_centiseconds(start, end, duration_ms)) for start, end in spans]
        for position in range(1, len(segment)):
            if segment[position][0] < segment[position - 1][1]:
                segment[position][0] = segment[position - 1][1]
                segment[position][1] = max(segment[position][1], segment[position][0] + 1)
        if segment and segment[-1][1] > upper:
            segment[-1][1] = upper
            segment[-1][0] = min(segment[-1][0], upper - 1)
            for position in range(len(segment) - 2, -1, -1):
                segment[position][1] = min(segment[position][1], segment[position + 1][0])
                segment[position][0] = min(segment[position][0], segment[position][1] - 1)
        for kept_index, (start, end) in zip(kept, segment):
            resolved[kept_index] = (start, end)
        index = segment_end
    return [
        None
        if interval is None
        else (_format_ass_centiseconds(interval[0]), _format_ass_centiseconds(interval[1]))
        for interval in resolved
    ]


def _dense_subset(spans: list[list[int]], lower: int, upper: int) -> tuple[int, int] | None:
    """First consecutive subset with more states than local centiseconds.

    Subset i..j fits its local window when j - i + 1 <= window_end -
    window_start, where the window is [floor(start_i / 10),
    ceil(end_j / 10)), capped by the segment bounds at the segment
    edges. Rearranged, an interior subset is dense when
    floor(start_i / 10) - i > window_end - j - 1, so a prefix maximum
    finds one in linear time.
    """
    best_index = None
    best_value = None
    for last, (_, end) in enumerate(spans):
        if last:
            value = spans[last][0] // 10 - last
            if best_value is None or value > best_value:
                best_index, best_value = last, value
        window_end = -(-end // 10)
        if last == len(spans) - 1:
            window_end = min(window_end, upper)
        if last + 1 > window_end - max(spans[0][0] // 10, lower):
            return 0, last
        if best_value is not None and best_value > window_end - last - 1:
            return best_index, last
    return None


def _format_ass_centiseconds(centiseconds: int) -> str:
    seconds, centis = divmod(centiseconds, 100)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02d}:{seconds:02d}.{centis:02d}"
