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
from decimal import Decimal, InvalidOperation, localcontext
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
    truncate_caption_text,
    validate_caption_style,
    validate_caption_words,
    windows_from_transcript,
)
from spawn_clipper.transcript import has_visible_text, normalize_transcript

CORE_ROOT = os.environ.get("OPENSHORTS_ROOT", "/opt/openshorts")
MAX_SHORTS_SCAN = 64
MAX_RENDER_BYTES = 64 * 1024 * 1024


def _read_render(path: Path) -> bytes:
    """Read a finished render, refusing an oversized one from its file size.

    Measuring an oversized render with read_bytes() first would load the
    whole file into memory just to reject it.
    """
    if path.stat().st_size > MAX_RENDER_BYTES:
        raise PolicyError("RENDER_TOO_LARGE")
    body = path.read_bytes()
    if len(body) > MAX_RENDER_BYTES:
        raise PolicyError("RENDER_TOO_LARGE")
    return body


def _probe_ms(raw: object) -> Decimal:
    """ffprobe's decimal seconds as exact milliseconds.

    Compare the decimal ffprobe reported, not a binary float:
    float("2.007000") * 1000 is 2007.0000000000002, which put a render
    exactly on the 250 ms tolerance edge past it (the importer's
    duration checks already compare the decimal the same way).
    """
    if not math.isfinite(float(raw)):
        raise ValueError(raw)
    try:
        seconds = Decimal(str(raw))
    except InvalidOperation as error:
        raise ValueError(raw) from error
    with localcontext() as context:
        context.prec = max(28, len(seconds.as_tuple().digits) + 4)
        return seconds * 1000


def _assert_render_output(path: Path, expected_ms: int) -> None:
    try:
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "format=duration:stream=codec_type,duration", "-of", "json",
             "-protocol_whitelist", "file,pipe", str(path)],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
            check=False, timeout=30,
        )
        document = json.loads(probe.stdout)
        durations = [
            _probe_ms(stream["duration"])
            for stream in document["streams"]
            if stream.get("codec_type") == "video"
        ]
        # The reviewed range is the whole authority for this upload, so
        # an output running past it carries source the owner never
        # chose: the auto/contain second encode takes the reframed
        # file whole (no -t), and an audio track can outlive the
        # picture. The too-short check below needs its mirror, holding
        # every reported duration -- each stream and the format
        # duration already probed above -- to the same 250 ms
        # tolerance frame/AAC padding gets on the short side.
        reported = [
            _probe_ms(stream["duration"])
            for stream in document["streams"]
        ]
        format_duration = document.get("format", {}).get("duration")
        if format_duration is not None:
            reported.append(_probe_ms(format_duration))
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError, KeyError, AttributeError) as error:
        raise PolicyError("RENDER_FAILED") from error
    if (
        probe.returncode != 0
        or len(durations) != 1
        or not math.isfinite(durations[0])
        or durations[0] <= 0
        or durations[0] < expected_ms - 250
        or any(
            not math.isfinite(duration)
            or duration <= 0
            or duration > expected_ms + 250
            for duration in reported
        )
    ):
        raise PolicyError("RENDER_FAILED")


def run_job(job: dict) -> dict:
    refuse_publish_environment()
    # Unconditional, before any download: the transcription path imports
    # the pinned core, so a missing/file/empty root must refuse here
    # rather than download first and import whatever `main` resolves to.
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
                headers={"host": host, "accept-encoding": "identity"},
                extensions={"sni_hostname": host},
            )
            response = None
            try:
                response = client.send(request, stream=True)
                if response.status_code != 200:
                    raise PolicyError("SOURCE_FETCH_FAILED")
                # As in importer._fetch_direct: httpx decodes
                # Content-Encoding before the byte cap below can run,
                # materializing a raw chunk's whole expansion first.
                # The signed source object is stored unencoded, so
                # refuse an encoded body unread.
                encoding = response.headers.get("content-encoding")
                if isinstance(encoding, str) and encoding.strip().lower() not in ("", "identity"):
                    raise PolicyError("SOURCE_FETCH_FAILED")
                with dest.open("wb") as handle:
                    for chunk in response.iter_bytes(65_536):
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
            # Only the status is read: without stream=True httpx reads
            # the whole response body into memory to report it, however
            # large the upload endpoint's reply is.
            response = client.send(request, stream=True)
            try:
                status = response.status_code
            finally:
                response.close()
    except httpx.HTTPError as error:
        raise PolicyError("SUGGESTION_UPLOAD_FAILED") from error
    if status not in (200, 201, 204):
        raise PolicyError("SUGGESTION_UPLOAD_FAILED")


def _block_url_ingest() -> None:
    try:
        import yt_dlp
    except ImportError:
        return

    def blocked(*_args, **_kwargs):
        raise PolicyError("URL_INGEST_DISABLED")

    yt_dlp.YoutubeDL = blocked


def _disable_openshorts_features() -> None:
    """Force the turned-off OpenShorts features off in the environment.

    Assign, never setdefault: a deployment or secret environment that
    presets ENABLE_URL_INGEST=1, or BILLING_ENABLED=false (which
    refuse_publish_environment accepts as disabled, but a truthiness
    check in the core would read as on), must not re-enable billing or
    URL ingest on the GPU path. framing.py forces its layout flags to
    "0" before imports for the same reason.
    """
    os.environ["BILLING_ENABLED"] = "0"
    os.environ["ENABLE_URL_INGEST"] = "0"


def _openshorts(source: Path, job: dict):
    """Transcribe with OpenShorts and optionally let its moment picker choose clips."""
    if CORE_ROOT not in sys.path:
        sys.path.insert(0, CORE_ROOT)
    _disable_openshorts_features()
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
    # Match transcript._milliseconds (half-up), not round()'s banker's
    # rounding: normalize_transcript rounds segment boundaries half-up and
    # then validates these word boundaries against them, so an exact
    # half-millisecond word start (0.0625s = 62.5ms) rounded down to 62
    # fell before its 63ms segment start and dropped every word timing.
    return int(math.floor(scaled + .5))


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


def _refused_transcript_text(text: str) -> bool:
    """Text the v2 evidence path and render admission both refuse.

    Bidi overrides/isolates and non-whitespace controls can make a
    caption display differently from the reviewed transcript, and a
    lone surrogate cannot be encoded into the suggestion document at
    all. The legacy path below retained all three, so its suggestion
    carried captions its own render request would reject.
    """
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return True
    return any(
        (ord(char) < 0x20 and char not in "\t\n\r")
        or 0x7F <= ord(char) <= 0x9F
        or 0x202A <= ord(char) <= 0x202E
        or 0x2066 <= ord(char) <= 0x2069
        or 0xE0000 <= ord(char) <= 0xE007F
        for char in text
    )


def _refused_language_label(language: str) -> bool:
    """The v2 language guard (transcript.py), mirrored for the legacy
    fallback. The language is an identifier-like label: beyond the
    caption refused set, the line/paragraph separators split it like a
    newline, the blank fillers and the combining grapheme joiner render
    blank, and every Cf character except ZWNJ/ZWJ (which real scripts
    need) makes distinct labels render as the same label. Private-use
    characters (category Co) are the same: no assigned glyph or meaning
    in an identifier-like label.
    Unicode noncharacters are category Cn, so the Cf check misses them;
    they are permanently reserved, never interchange text.
    An unassigned code point (Cn) is no character at all and likewise
    displays as nothing alone and collides embedded.
    The Specials characters U+FFF0-U+FFF8 (unassigned) and U+FFFC/U+FFFD
    (object replacement / replacement) have no glyph of their own either.
    """
    return _refused_transcript_text(language) or any(
        ord(char) < 0x20
        or 0xFFF0 <= ord(char) <= 0xFFF8
        or ord(char) in (0xFFFC, 0xFFFD)
        or char in "\u2028\u2029\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\u034f"
        or (unicodedata.category(char) == "Cf" and char not in "\u200c\u200d")
        or unicodedata.category(char) == "Co"
        or 0xFDD0 <= ord(char) <= 0xFDEF
        or (ord(char) & 0xFFFF) >= 0xFFFE
        or (
            unicodedata.category(char) == "Cn"
            and not 0xFDD0 <= ord(char) <= 0xFDEF
            and ord(char) & 0xFFFE != 0xFFFE
            and not 0xFFF0 <= ord(char) <= 0xFFFD
        )
        for char in language
    )


def _transcript(raw: object, duration_ms: int) -> dict:
    payload = raw if isinstance(raw, dict) else {}
    raw_segments = payload.get("segments")
    segment_list = raw_segments if isinstance(raw_segments, list) else []
    segments = []
    seen_segments = set()
    # The 512 cap is on retained segments (below), so blank or invalid
    # segments must not consume it: scan up to the same input bound
    # normalize_transcript enforces, then keep the earliest 512 retained.
    for segment in segment_list[:16_384]:
        if not isinstance(segment, dict):
            continue
        if (
            "start" not in segment
            or "end" not in segment
            or not isinstance(segment.get("text"), str)
        ):
            continue
        start = _seconds_to_ms(segment.get("start"))
        end = _seconds_to_ms(segment.get("end"))
        if start is None or end is None:
            continue
        # Match normalize_transcript: half-up rounding must not drop a
        # real sub-millisecond segment it collapsed to an empty interval,
        # or one whose end rounds a millisecond past the media duration.
        raw_start, raw_end = segment.get("start", 0), segment.get("end", 0)
        if end == duration_ms + 1 and start < duration_ms:
            end = duration_ms
        if (start == end and float(raw_start) < float(raw_end)
                and 0 <= start <= duration_ms):
            if end < duration_ms:
                end += 1
            elif start > 0:
                start -= 1
        text = segment["text"].strip()[:500]
        # Visibility is tested on the 500 characters actually retained:
        # visible text past the cut cannot rescue a blank stored caption.
        if text and has_visible_text(text) and not _refused_transcript_text(text) and 0 <= start < end <= duration_ms:
            normalized = {"start_ms": start, "end_ms": end, "text": text}
            words = _transcript_words(segment.get("words"), start, end)
            if words:
                normalized["words"] = words
            # Match normalize_transcript: an exact repeat of a retained
            # segment is the same speech reported twice, not a second
            # voice; it must not consume the retained cap or double the
            # caption text when overlapping rows merge.
            key = (start, end, text, tuple(
                (word["start_ms"], word["end_ms"], word["text"])
                for word in normalized.get("words", [])
            ))
            if key in seen_segments:
                continue
            seen_segments.add(key)
            segments.append(normalized)
    # Match normalize_transcript (transcript.py): segment order from the
    # transcriber is not guaranteed chronological, and window/caption
    # planning downstream assumes it is.
    segments.sort(key=lambda segment: (segment["start_ms"], segment["end_ms"]))
    # The retained label is checked, not the raw value: a mark-only (or
    # otherwise blank-rendering) label displays as nothing in the v1
    # suggestion document, so it takes the same "unknown" fallback as
    # an empty label, matching the v2 language guard in transcript.py.
    # A non-string language is not a label: stringifying it retained a
    # Python repr ("['en']", "True", "123") as the suggestion's language
    # instead of the "unknown" fallback, like the non-string title the
    # picked-short path already refuses to stringify. The retained label
    # is also capped at 32 UTF-16 units, as the v2 guard caps it, not 32
    # code points (17 astral characters are 34 units).
    raw_language = payload.get("language")
    language = (
        truncate_caption_text(raw_language.strip(), 32)
        if isinstance(raw_language, str)
        else "unknown"
    )
    if not language or not has_visible_text(language) or _refused_language_label(language):
        language = "unknown"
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
        if not text or not has_visible_text(text) or _refused_transcript_text(text) or caption_word_text_units(text) > MAX_CAPTION_WORD_TEXT or not previous_end <= word_start < word_end <= end:
            return []
        words.append({"start_ms": word_start, "end_ms": word_end, "text": text})
        previous_end = word_end
    return words


def _frame(source: Path) -> dict | None:
    """Stored frame size, or None when the probe cannot say.

    The frame is optional metadata: callers already fall back to a centre
    crop and square pixels without it. A capture backend that raises on
    open/read/release, or reports a non-finite dimension, must therefore
    read as "unknown" instead of failing a job whose transcript is done.
    """
    try:
        import cv2
    except ImportError:
        return None
    capture = None
    try:
        capture = cv2.VideoCapture(str(source))
        raw_width = capture.get(cv2.CAP_PROP_FRAME_WIDTH)
        raw_height = capture.get(cv2.CAP_PROP_FRAME_HEIGHT)
    except Exception:
        return None
    finally:
        if capture is not None:
            try:
                capture.release()
            except Exception:
                pass
    try:
        width = int(float(raw_width))
        height = int(float(raw_height))
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(float(raw_width)) or not math.isfinite(float(raw_height)):
        return None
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
    try:
        probe = subprocess.run(
            [
                "ffprobe", "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=sample_aspect_ratio:stream_side_data_list", "-of", "json",
                "-protocol_whitelist", "file,pipe", str(source),
            ],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, check=False, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        # ffprobe missing/unexecutable is the same "does not say" as a
        # timeout: square pixels, not a failed job.
        return 1.0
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


def _from_shorts(shorts: list, transcript: dict, job: dict, frame: dict | None, sample_aspect: float = 1.0) -> list[dict]:
    if not isinstance(shorts, list):
        return []
    clips = []
    duration = int(job["duration_ms"])
    max_clips = int(job["max_clips"])
    if max_clips <= 0:
        return []
    scan_limit = min(MAX_SHORTS_SCAN, max_clips * 8)
    suggested: list[tuple[int, int]] = []
    for short in shorts[:scan_limit]:
        if len(clips) >= max_clips:
            break
        if not isinstance(short, dict):
            continue
        start = _seconds_to_ms(short.get("start", 0))
        end = _seconds_to_ms(short.get("end", 0))
        if start is None or end is None:
            continue
        # A suggestion that starts before the source clamps to its head,
        # like one that ends past the tail clamps below: dropping it lost
        # a usable opening moment over a start the picker placed a little
        # early. Clamp before the 60s cap so the cap measures from the
        # retained start, not from before the source.
        start = max(0, start)
        end = min(end, start + 60_000, duration)
        # A render clip must span at least one second (parse_render_request
        # and windows_from_transcript enforce the same floor); a shorter
        # suggestion, including one clamped at the source tail, can never
        # be rendered and only consumes a max_clips slot.
        if end - start < 1000:
            continue
        # The upstream picker can return the same moment twice, and two
        # different raw ranges can also clamp to the same clip above
        # (e.g. ends past the 60s cap or the source tail). A repeat is
        # the same suggestion, not a second moment: it would only burn
        # a max_clips slot and push a distinct clip out of the list. The
        # same holds for a near-repeat shifted by a fraction of a second:
        # a range overlapping an already suggested clip by at least half
        # of the longer clip is that moment again, not a distinct one.
        # Measuring against the longer clip keeps the test symmetric: a
        # long range that merely contains a short earlier suggestion is
        # mostly new footage, not a repeat of it. A small overlap at the
        # edge likewise stays a separate suggestion.
        if any(
            (min(end, prev_end) - max(start, prev_start)) * 2
            >= max(end - start, prev_end - prev_start)
            for prev_start, prev_end in suggested
        ):
            continue
        suggested.append((start, end))
        # The upstream title/hook are display text, not arbitrary values:
        # a non-string title was stringified ("True", "{'x': 1}") and a
        # whitespace- or blank-rendering-only title blocked the hook
        # fallback while displaying as nothing. Take the first candidate
        # whose retained (stripped, 120-character) form has visible text,
        # like the malformed-row handling above; otherwise no title.
        title = next(
            (
                candidate.strip()[:120]
                for candidate in (short.get("title"), short.get("hook"))
                if isinstance(candidate, str)
                and has_visible_text(candidate.strip()[:120])
                and not _refused_transcript_text(candidate.strip()[:120])
            ),
            None,
        )
        clips.append(
            {
                "in_ms": start,
                "out_ms": end,
                "title": title,
                "captions": _captions_between(transcript, start, end),
                # The crop is a share of the displayed picture, as in run_job:
                # an anamorphic source's stored grid is not its displayed size.
                "crop": _center_crop(frame, job["aspect"], sample_aspect),
                "face_track": None,
            }
        )
    return clips


def _words_between(segment: dict, start: int, end: int) -> list[dict]:
    """Words of one segment whose whole interval lies inside a clip.

    A word straddling the clip boundary is spoken on both sides of the
    cut, so neither clip can claim it. A segment without a usable words
    list, or with one malformed word row, yields no words: the caller
    omits the caption instead of guessing which words belong to the clip.
    """
    raw = segment.get("words")
    if not isinstance(raw, list):
        return []
    words = []
    for word in raw:
        if not isinstance(word, dict):
            return []
        # int()/str() coercion would silently repair a malformed row into
        # different evidence: True became 1 ms, 10_000.9 truncated to
        # 10_000, "10000" parsed, and a non-string text stringified. The
        # normalized producers emit exact int milliseconds and str text;
        # anything else is the malformed row the docstring omits.
        raw_start, raw_end, raw_text = (
            word.get("start_ms"), word.get("end_ms"), word.get("text"))
        if type(raw_start) is not int or type(raw_end) is not int \
                or not isinstance(raw_text, str):
            return []
        word_start, word_end = raw_start, raw_end
        text = raw_text.strip()
        if word_end <= word_start or not text:
            return []
        if start <= word_start and word_end <= end:
            words.append({"start_ms": word_start, "end_ms": word_end, "text": text})
    return words


def _captions_between(transcript: dict, start: int, end: int) -> list[dict]:
    captions = []
    for segment in transcript.get("segments") or []:
        if segment["end_ms"] <= start or segment["start_ms"] >= end:
            continue
        if segment["start_ms"] >= start and segment["end_ms"] <= end:
            captions.append(
                {
                    "start_ms": segment["start_ms"],
                    "end_ms": segment["end_ms"],
                    "text": truncate_caption_text(segment["text"]),
                }
            )
        else:
            # The segment straddles the clip boundary: its sentence text
            # is spoken partly outside this clip, and which words fall
            # inside is unknown without word timing. Use the segment's
            # verified word timings when it carries them; otherwise omit
            # the caption rather than display opening speech in the tail
            # clip (or vice versa). A long segment split into two clips
            # by _split_long_segments reaches this branch in both.
            words = _words_between(segment, start, end)
            if words:
                captions.append(
                    {
                        "start_ms": min(word["start_ms"] for word in words),
                        "end_ms": max(word["end_ms"] for word in words),
                        "text": truncate_caption_text(
                            " ".join(word["text"] for word in words)
                        ),
                    }
                )
    # The 32-row cap is on the serialized track admission validates, so
    # count it after overlapping voices merge into one row: capping the
    # raw rows first dropped a later segment even when the merge had
    # freed a slot. Both transcript producers bound retained segments:
    # 512 on the legacy path and MAX_SEGMENTS on the v2 path.
    return _non_overlapping_captions(captions)[:32]


def _non_overlapping_captions(captions: list[dict]) -> list[dict]:
    """Serialize overlapping voices onto the single caption track.

    Render admission refuses overlapping captions (one burned-in track),
    so a suggestion built from simultaneous voices must not carry rows
    its own render request would reject. Each connected group of
    overlapping rows becomes one row spanning the group's union with
    every voice's text joined in start order, so neither voice nor any
    transcript text is dropped. When the joined text would exceed the
    admission cap, the union interval is instead partitioned between
    the voices in start order, keeping each text whole and untruncated.
    Each voice's slice is proportional to how long it speaks: equal
    slices would show a short voice that starts near the end of the
    union seconds before it speaks, and cut a long voice off halfway
    through its own interval.
    Non-overlapping rows keep their exact intervals and text.
    """
    ordered = sorted(
        captions, key=lambda caption: (caption["start_ms"], caption["end_ms"])
    )
    groups: list[list[dict]] = []
    group_end = 0
    for caption in ordered:
        if groups and caption["start_ms"] < group_end:
            groups[-1].append(caption)
            group_end = max(group_end, caption["end_ms"])
        else:
            groups.append([caption])
            group_end = caption["end_ms"]
    result = []
    for group in groups:
        if len(group) == 1:
            result.append(group[0])
            continue
        start = min(row["start_ms"] for row in group)
        end = max(row["end_ms"] for row in group)
        joined = " ".join(row["text"] for row in group if row["text"])
        if truncate_caption_text(joined) == joined or end - start < len(group):
            result.append(
                {"start_ms": start, "end_ms": end, "text": truncate_caption_text(joined)}
            )
            continue
        durations = [
            max(1, row["end_ms"] - row["start_ms"]) for row in group
        ]
        total_duration = sum(durations)
        boundaries = [start]
        elapsed = 0
        for index, duration in enumerate(durations[:-1], start=1):
            elapsed += duration
            boundary = start + (end - start) * elapsed // total_duration
            boundaries.append(
                min(
                    max(boundary, boundaries[-1] + 1),
                    end - (len(group) - index),
                )
            )
        boundaries.append(end)
        for index, row in enumerate(group):
            result.append(
                {
                    "start_ms": boundaries[index],
                    "end_ms": boundaries[index + 1],
                    "text": row["text"],
                }
            )
    return result


# Bounds for locating the face-track sample by decoded presentation
# timestamp: at most this many seeks, then at most this many sequential
# frames decoded forward from a frame at or before the clip midpoint.
_FACE_SAMPLE_MAX_SEEKS = 20
_FACE_SAMPLE_MAX_WALK = 600


def _face_sample(capture, cv2, in_ms: int, out_ms: int):
    """The frame displayed at the clip midpoint, or None.

    A seek cannot be trusted to land there: OpenCV's FFmpeg backend turns
    a CAP_PROP_POS_MSEC request back into a frame number with the average
    fps, so on a variable-frame-rate source the decoded frame can sit
    seconds outside the clip. Selection therefore depends on the decoded
    frame's own presentation timestamp (CAP_PROP_POS_MSEC after the read):
    aim at the midpoint, then bisect the seek target between a frame
    decoded at or before the midpoint and one decoded after it until a
    frame from inside the clip interval turns up, and finally walk
    forward sequentially (timestamps only advance) to the frame displayed
    at the midpoint. A frame whose interval spans the midpoint counts
    even if it starts before in_ms. When no such frame can be obtained
    within the bounds, return None so the caller keeps the fallback crop
    instead of attaching a face from another interval.
    """
    midpoint = (in_ms + out_ms) / 2
    # A frame decoded just after the midpoint is the sample when it is
    # within about a frame interval of it; the reported fps only sizes
    # that tolerance, it never selects the frame.
    fps = capture.get(cv2.CAP_PROP_FPS)
    tolerance = max(50.0, 2000 / fps) if isinstance(fps, (int, float)) and math.isfinite(fps) and fps > 0 else 50.0
    seeks = 0
    best = None  # Closest frame decoded inside the interval, as a fallback.

    def decoded_pts() -> float | None:
        pts = capture.get(cv2.CAP_PROP_POS_MSEC)
        if isinstance(pts, (int, float)) and math.isfinite(pts) and pts >= 0:
            return float(pts)
        return None

    def probe(target_ms: float):
        nonlocal seeks
        seeks += 1
        if capture.set(cv2.CAP_PROP_POS_MSEC, target_ms) is False:
            return None
        ok, image = capture.read()
        pts = decoded_pts() if ok else None
        return (image, pts, target_ms) if pts is not None else None

    def walk(image, pts: float):
        # The capture sits just after (image, pts), with pts <= midpoint.
        for _ in range(_FACE_SAMPLE_MAX_WALK):
            if pts >= midpoint:
                break
            ok, next_image = capture.read()
            next_pts = decoded_pts() if ok else None
            if next_pts is None:
                break  # EOF: (image, pts) is the last frame.
            if next_pts <= pts:
                return None  # Timestamps do not advance; selection is blind.
            if next_pts > midpoint:
                return image  # This frame is the one displayed at the midpoint.
            image, pts = next_image, next_pts
        return image if in_ms <= pts <= out_ms else None

    def settle(sample):
        """(done, image) for a frame decoded inside the interval. Not done
        when it sits too far past the midpoint to be the displayed frame
        and the search should keep narrowing toward it."""
        nonlocal best
        image, pts, _target = sample
        if pts < midpoint:
            return True, walk(image, pts)
        if pts - midpoint <= tolerance:
            return True, image
        if best is None or pts < best[1]:
            best = sample
        return False, None

    target = midpoint
    sample = probe(target)
    while sample is None and target > 1 and seeks < _FACE_SAMPLE_MAX_SEEKS:
        # The seek may have landed past EOF under a nominal reported fps.
        target /= 2
        sample = probe(target)
    if sample is None:
        return None
    if in_ms <= sample[1] <= out_ms:
        done, image = settle(sample)
        if done:
            return image

    if sample[1] < in_ms:
        # Undershoot: the frames before the clip are denser than the
        # average fps suggests. Aim later until a frame lands past the
        # clip (or past EOF), bracketing the midpoint from below.
        lo_target, lo_sample, hi_target = target, sample, None
        while seeks < _FACE_SAMPLE_MAX_SEEKS:
            target = max(lo_target * 2, lo_target + (midpoint - lo_sample[1]))
            sample = probe(target)
            if sample is not None and in_ms <= sample[1] <= out_ms:
                done, image = settle(sample)
                if done:
                    return image
                hi_target = target
                break
            if sample is None or sample[1] > out_ms:
                hi_target = target
                break
            lo_target, lo_sample = target, sample
        if hi_target is None:
            return best[0] if best is not None else None
    else:
        # Overshoot: bracket the midpoint between the start of the
        # source and this seek target.
        lo_target, lo_sample, hi_target = 0.0, None, target

    while seeks < _FACE_SAMPLE_MAX_SEEKS and hi_target - lo_target > 1:
        target = (lo_target + hi_target) / 2
        sample = probe(target)
        if sample is None:
            hi_target = target
            continue
        if in_ms <= sample[1] <= out_ms:
            done, image = settle(sample)
            if done:
                return image
            hi_target = target
            continue
        if sample[1] <= midpoint:
            lo_target = target
            if lo_sample is None or sample[1] > lo_sample[1]:
                lo_sample = sample
        else:
            hi_target = target

    # No seek landed close enough to the midpoint (the interval may hold
    # no frame timestamp at all). Walk sequentially from the best frame
    # decoded at or before the midpoint, re-seeking to it first because
    # the capture has moved; failing that, keep the closest frame decoded
    # inside the interval, if any.
    if seeks >= _FACE_SAMPLE_MAX_SEEKS:
        return best[0] if best is not None else None
    sample = probe(lo_sample[2] if lo_sample is not None else 0)
    if sample is None:
        return best[0] if best is not None else None
    if sample[1] <= midpoint:
        image = walk(sample[0], sample[1])
        return image if image is not None else (best[0] if best is not None else None)
    if in_ms <= sample[1] <= out_ms and (best is None or sample[1] < best[1]):
        return sample[0]
    return best[0] if best is not None else None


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
        width = frame["width"]
        height = frame["height"]
        for clip in clips:
            try:
                # Sample the frame displayed at the clip midpoint, selected by
                # its decoded presentation timestamp; without one, keep the
                # fallback crop rather than follow a face from another moment.
                image = _face_sample(capture, cv2, clip["in_ms"], clip["out_ms"])
                if image is None:
                    continue
                # The detector box is in the sampled image's pixels, so
                # clamp and normalize against that image's own size: a
                # source whose resolution changes mid-file (a splice or a
                # screen-recording resize, stored as-is by the importer
                # copy path) samples a frame of a different size than the
                # one probed at open, and the first frame's dimensions
                # dragged the crop off the face -- or clamped a face past
                # its edge to an empty intersection and dropped it.
                shape = getattr(image, "shape", None)
                if shape is not None and len(shape) >= 2 and shape[0] > 0 and shape[1] > 0:
                    height, width = shape[0], shape[1]
                else:
                    width, height = frame["width"], frame["height"]
                candidates = main.detect_face_candidates(image) or []
                # One malformed candidate must not cost the clip its face
                # track: a non-dict row, a missing or non-finite box, or a
                # non-finite score (NaN also wins max() comparisons, so a
                # NaN-scored row shadowed every real detection) is skipped
                # on its own, like a failed clip is skipped above. A missing
                # score still counts as 0, as before.
                usable = []
                for item in candidates:
                    if not isinstance(item, dict):
                        continue
                    score = item.get("score")
                    if score is None:
                        score = 0
                    if isinstance(score, bool) or not isinstance(score, (int, float)):
                        continue
                    box = item.get("box")
                    if not isinstance(box, (tuple, list)) or len(box) != 4:
                        continue
                    if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in box):
                        continue
                    try:
                        if not math.isfinite(score) or any(not math.isfinite(v) for v in box):
                            continue
                    except OverflowError:
                        # isfinite converts integers to float; an overflowing
                        # row must not discard the other detections either.
                        continue
                    if box[2] <= 0 or box[3] <= 0:
                        continue
                    x, y, w, h = box
                    # Clamp each candidate as an interval before ranking. A
                    # partially visible face keeps only its visible portion;
                    # a wholly off-frame box cannot shadow a visible face.
                    left = max(0, min(width, x))
                    right = max(left, min(width, x + w))
                    top = max(0, min(height, y))
                    bottom = max(top, min(height, y + h))
                    if right <= left or bottom <= top:
                        continue
                    usable.append((score, (left, right, top, bottom)))
                if not usable:
                    continue
                left, right, top, bottom = max(usable, key=lambda item: item[0])[1]
                track = {
                    "t_ms": int((clip["in_ms"] + clip["out_ms"]) / 2),
                    "x": left / width,
                    "y": top / height,
                    "width": (right - left) / width,
                    "height": (bottom - top) / height,
                }
                clip["face_track"] = [track]
                if clip["aspect"] == "9:16":
                    clip["crop"] = _crop_around(track, width * sample_aspect / height)
            except Exception:
                # Best-effort is per clip: one clip's failed sample (a
                # detector error, a malformed candidate box, a seek/read
                # failure) keeps its fallback crop and must not strip
                # face tracks from every later clip in the suggestion.
                continue
    except Exception:
        return
    finally:
        capture.release()


def _nine_sixteen_window(frame_aspect: float) -> tuple[float, float]:
    """Width and height share of the largest 9:16 window of a displayed picture.

    A picture wider than 9:16 keeps its full height. A taller one (a 9:19.5
    or 9:20 phone recording) keeps its full width instead: the manual render
    scales the crop to 720x1280, so a full-frame crop squeezed it vertically.
    """
    if frame_aspect >= 9 / 16:
        return (9 / 16) / frame_aspect, 1
    return 1.0, frame_aspect / (9 / 16)


def _crop_around(face: dict, frame_aspect: float) -> dict:
    norm_w, norm_h = _nine_sixteen_window(frame_aspect)
    center = face["x"] + face["width"] / 2
    x = min(max(0.0, center - norm_w / 2), 1 - norm_w)
    middle = face["y"] + face["height"] / 2
    y = min(max(0.0, middle - norm_h / 2), 1 - norm_h) if norm_h < 1 else 0
    return {"x": x, "y": y, "width": norm_w, "height": norm_h}


def _center_crop(frame: dict | None, aspect: str, sample_aspect: float = 1.0) -> dict | None:
    if aspect != "9:16" or not frame:
        return {"x": 0, "y": 0, "width": 1, "height": 1} if aspect == "16:9" else None
    # A 9:16 window of the picture as displayed, not of its stored pixel grid.
    ratio = frame["width"] * sample_aspect / frame["height"]
    width, height = _nine_sixteen_window(ratio)
    return {"x": (1 - width) / 2, "y": (1 - height) / 2 if height < 1 else 0, "width": width, "height": height}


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
                # Like every other encode here: pin the first video and the
                # first audio stream, and 8-bit 4:2:0. Without `-map`, ffmpeg
                # picks its own audio stream — a default-flagged or
                # most-channelled second track — instead of the source's first.
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                # Like the importer: the source's tags (a phone recording's
                # GPS location, title, comment) and chapters do not travel
                # into a clip the owner shares.
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                str(cut),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=180,
        )
        aspect = 9 / 16 if job["aspect"] == "9:16" else 16 / 9
        main.process_video_to_vertical(str(cut), str(rendered), aspect_ratio=aspect, watermark=False)
        body = _read_render(rendered)
        # Probe before uploading, as render_chosen does: ffmpeg exits 0
        # with an empty MP4 when the cut starts past the source end, and
        # a short render must be refused, not delivered as a success.
        _assert_render_output(rendered, clip["out_ms"] - clip["in_ms"])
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
    # Auto/contain framing imports the OpenShorts core below; the same
    # turned-off flags _openshorts forces must already be "0" by then.
    _disable_openshorts_features()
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
            body = _read_render(output)
            _assert_render_output(output, clip["out_ms"] - clip["in_ms"])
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
    try:
        probe = subprocess.run(
            [
                "ffprobe", "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=width,height:stream_side_data_list",
                "-of", "json", "-protocol_whitelist", "file,pipe", str(source),
            ],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, check=False, timeout=30,
        )
    except subprocess.TimeoutExpired as error:
        raise PolicyError("RENDER_FAILED") from error
    if probe.returncode != 0:
        raise PolicyError("RENDER_FAILED")
    try:
        stream = json.loads(probe.stdout)["streams"][0]
        width, height = int(stream["width"]), int(stream["height"])
        rotations = [float(side_data["rotation"]) for side_data in stream.get("side_data_list", []) if "rotation" in side_data]
    except (ValueError, TypeError, KeyError, IndexError) as error:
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
                "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
                "-c:v", "libx264",
                "-preset", "veryfast", "-pix_fmt", "yuv420p", "-crf", "18", "-c:a", "aac", str(cut),
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)
            actual = reframe_clip(cut, reframed, CORE_ROOT, framing)
            print(f"SPAWN clip framing: {actual}", flush=True)
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", str(reframed),
                "-vf", f"subtitles={captions},setsar=1", "-map", "0:v:0", "-map", "0:a:0?",
                "-map_metadata", "-1", "-map_chapters", "-1",
                "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-crf", "20",
                "-maxrate", "6M", "-bufsize", "12M", "-c:a", "aac",
                "-movflags", "+faststart", str(output),
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)
        finally:
            cut.unlink(missing_ok=True)
            reframed.unlink(missing_ok=True)
        return
    # Like the contain path, deliver square pixels: the crop's share of the
    # picture fills a true 9:16 frame even when the source stores wide pixels.
    # Map the stream _probe_size measured and the first audio stream, as the
    # contain path does, rather than ffmpeg's own picks.
    # Express the crop as shares of in_w/in_h, not fixed pixels from the
    # first frame _probe_size measured: a source whose resolution changes
    # mid-clip (a splice or screen-recording resize the importer copy path
    # stores as-is) shrank below the fixed rectangle and ffmpeg refused
    # the whole encode, while the contain path's per-frame expression
    # rendered it. float() keeps only numbers in the filter string.
    cx, cy = float(crop["x"]), float(crop["y"])
    cw, ch = float(crop["width"]), float(crop["height"])
    crop_filter = (
        f"crop=w='min(in_w,max(2,trunc(in_w*{cw!r})))'"
        f":h='min(in_h,max(2,trunc(in_h*{ch!r})))'"
        f":x='max(0,min(in_w-out_w,trunc(in_w*{cx!r})))'"
        f":y='max(0,min(in_h-out_h,trunc(in_h*{cy!r})))'"
    )
    subprocess.run(
        [
            "ffmpeg", "-y", "-ss", f"{start:.3f}", "-to", f"{end:.3f}", "-protocol_whitelist", "file,pipe", "-i", str(source),
            "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
            "-vf", f"{crop_filter},scale=720:1280,setsar=1,subtitles={captions}",
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            # Bound the deliverable like the auto/contain encode: without a
            # maxrate a noisy 60-second clip encodes far past the 64 MiB
            # render cap and is only refused after the full encode.
            "-maxrate", "6M", "-bufsize", "12M", "-c:a", "aac",
            # Like the auto/contain deliverable: moov up front, so playback
            # can start before the whole clip has downloaded.
            "-movflags", "+faststart", str(output),
        ],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180,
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
    # The 32-row cap is on the rendered track, so count it after the
    # rows this loop skips (non-dict, blank, unusable timing, or wholly
    # outside the clip): capping the raw rows first let one skipped row
    # consume a slot and dropped the 32nd renderable caption, the same
    # cap-after-filtering rule _captions_between applies after merging.
    for caption in captions:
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
        if len(sentence_captions) >= 32:
            break
    # Adjacent sentence captions can overlap after centisecond
    # rounding/clamping just like karaoke intervals, so resolve
    # non-overlapping captions together. Captions that overlap in ms
    # (admission refuses them, but a direct caller may still pass them)
    # keep their independent intervals, as do more captions than
    # centiseconds in the clip. Dense captions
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
    # Bidi embedding, override and isolate controls survive split() too:
    # admission refuses them (policy._caption_text_invalid) because they can
    # make the burned-in caption display differently from the reviewed text,
    # so strip the same set here instead of writing it into the .ass file.
    # Joiners stay: real scripts and emoji sequences need them.
    text = "".join(
        ch
        for ch in text
        if unicodedata.category(ch) != "Cc"
        and not 0x202A <= ord(ch) <= 0x202E
        and not 0x2066 <= ord(ch) <= 0x2069
    )
    return text.translate(str.maketrans({"\\": "＼", "{": "｛", "}": "｝"}))


def _words_match_captions(captions: list, words: list, duration_ms: int) -> bool:
    try:
        validate_caption_words(words, duration_ms)
    except PolicyError:
        return False
    # _ass skips non-dict caption rows on the sentence path; a malformed
    # row's text is unknown, so word timing cannot be verified against
    # the captions. Refuse the karaoke match instead of crashing on
    # caption.get(...) and let the sentence path skip the row.
    if not isinstance(captions, list) or any(not isinstance(caption, dict) for caption in captions):
        return False
    # casefold, like read_edit_manifest: a v2 manifest admitted there with
    # "STRASSE" captions over "straße" words must still render its karaoke.
    # Typographic punctuation folds too, for the same reason: a caption
    # edited to "Don’t" or "well–known" is the same text as the ASR words
    # "Don't" / "well-known", so the straight and curly spellings must
    # compare equal or the render silently drops to sentence captions.
    punctuation = str.maketrans({
        "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'",
        "“": '"', "”": '"', "„": '"', "″": '"',
        "–": "-", "—": "-", "―": "-",
    })
    normalize = lambda text: " ".join(
        unicodedata.normalize("NFKC", text).casefold().translate(punctuation).split())
    # Captions may be listed out of order (admission allows it and
    # compares them in time order); words are sequential, so read the
    # captions in time order too or the match fails and karaoke is
    # silently dropped to the sentence fallback.
    def caption_order(caption: dict) -> tuple:
        start = _coerce_ms(caption.get("from_ms"))
        end = _coerce_ms(caption.get("to_ms"))
        return (start is None, start or 0, end is None, end or 0)
    ordered = sorted(captions, key=caption_order)
    caption_text = " ".join(str(caption.get("text") or "") for caption in ordered)
    if normalize(caption_text) != normalize(" ".join(word["text"] for word in words)):
        return False
    # Text alone does not bind the words to the captions they transcribe:
    # read_edit_manifest refuses caption words timed outside their captions,
    # and displaced legacy metadata would otherwise move the reviewed caption
    # to the word times instead of keeping sentence timing. Consume each
    # caption's normalized words in order, so a word bunched into some other
    # caption is still outside the caption it transcribes.
    remaining = [normalize(word["text"]).split() for word in words]
    index = 0
    for caption in ordered:
        expected = normalize(str(caption.get("text") or "")).split()
        if not expected:
            continue
        start = _coerce_ms(caption.get("from_ms"))
        end = _coerce_ms(caption.get("to_ms"))
        if start is None or end is None:
            return False
        while expected:
            if index >= len(words):
                return False
            tokens = remaining[index]
            if not tokens or tokens != expected[:len(tokens)]:
                return False
            if not (start <= words[index]["from_ms"] and words[index]["to_ms"] <= end):
                return False
            expected = expected[len(tokens):]
            index += 1
    return index == len(words)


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
    # _group_position keeps the complete block, outline and shadow
    # included, inside 36px safe margins on the 720px-wide canvas.
    # The usual 620px cap only leaves room for that edge up to 14px;
    # at the admitted maximum (outline 10 + shadow 6) it placed the
    # right edge past the margin, so fit to the margin instead.
    edge = style["outline_width"] + style["shadow"]
    limit = min(620, 720 - 72 - 2 * edge)
    if font.getlength(" ".join(texts)) <= limit:
        return size, None
    breaks = list(range(1, len(texts))) or [None]
    def width(at, face):
        rows = [" ".join(texts)] if at is None else [" ".join(texts[:at]), " ".join(texts[at:])]
        return max(face.getlength(row) for row in rows)
    split = min(breaks, key=lambda at: width(at, font))
    # Legacy sentence captions may contain a single 240-character URL/token.
    # Keep fitting below the normal word size floor rather than place it offscreen.
    while size > 1 and width(split, _caption_font(size, style["font"])) > limit:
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
    neighbouring states, unless another interval's centiseconds overlap
    theirs (a short state rounding into a long neighbour's first
    centisecond, or two long intervals clamped at the clip tail across a
    short separator), in which case neither is anchored. The remaining
    intervals are resolved in the segments between anchored intervals: a
    consecutive subset that has more states than centiseconds in its
    local time window [floor(start / 10), ceil(end / 10)) is coalesced
    by merging its shortest adjacent states (merged entries return None), so a dense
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
        # A long interval can still overlap another interval after
        # rounding: a short state just before it can round into its
        # first centisecond (511-513 ms and 514-600 ms both start at
        # 0.51 s), and two long intervals clamped at the clip end can
        # overlap even when a short interval separates them in ms
        # (1985-2005 and 2008-2018 ms in a 2018 ms clip both reach
        # 2.01 s). Anchoring the long interval then left the short
        # state no centisecond of its own -- coalesced away on the
        # karaoke path, emitted overlapping on the sentence path -- so
        # neither is anchored and the segment resolver shifts them
        # apart instead. Check every other interval, not only the
        # immediate neighbours, so retained anchors are pairwise
        # disjoint.
        desired_overlap = any(
            desired[index][0] < desired[other][1]
            and desired[other][0] < desired[index][1]
            for other in range(len(intervals_ms))
            if other != index
        )
        anchored.append(disjoint or (end - start >= 10 and not desired_overlap))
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
