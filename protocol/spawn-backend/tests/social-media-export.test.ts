import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures: one enabled video
// track, 40 samples at 20 fps in 10 chunks inside one mdat, no audio. Movie and
// media share one timescale, so one tick means the same in both.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const WIDTH = 320;
const HEIGHT = 240;
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
// ffmpeg's own AAC encoder at 44.1 kHz: 1024-sample frames, 1024 priming samples.
const AUDIO_TIMESCALE = 44100;
const AAC_FRAME_TICKS = 1024;
const AUDIO_SAMPLE_BYTES = 40;
const AUDIO_PRIMING = 1024;
// An AAC-LC, 44.1 kHz stereo `esds` (ISO 14496-14) in one-byte descriptor
// sizes; byte 11 is the objectTypeIndication and byte 26 the AudioSpecificConfig,
// whose first five bits are the audio object type and next four the sampling
// rate index.
const ESDS = Buffer.from(
  "000000000319000000041440150000000001f4000001f40005021210060102",
  "hex",
);
// The `esds` ffmpeg 8.0.1 writes for AAC-LC, 44.1 kHz stereo, with every
// descriptor size in four 7-bit groups.
const ESDS_FFMPEG = Buffer.from(
  "000000000380808025000100048080801740150000000001f400000008c30580808005121056e500068080800102",
  "hex",
);
// Recorded from `ffmpeg -c:v libx264` (SPS/PPS only; never decoded here).
const AVC_C = Buffer.from(
  "0164000dffe100176764000dacb20283f60220000003002000000781e2854901000668ebc3cb22c0fdf8f800",
  "hex",
);

function u32(...values: number[]): Buffer {
  const bytes: number[] = [];
  for (const value of values) bytes.push(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  return Buffer.from(bytes);
}
function u16(...values: number[]): Buffer {
  return Buffer.from(values.flatMap((value) => [(value >>> 8) & 255, value & 255]));
}
function text(value: string): Buffer {
  return Buffer.from(value, "latin1");
}
function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(body.length + 8), text(type), body]);
}

interface Edit {
  /** elst media_time in media ticks. */
  mediaTime: number;
  /** elst media_rate_integer. */
  rate?: number;
}
interface Fixture {
  /** Omit for no edit list. */
  edit?: Edit;
  /** ctts entries as [sample count, composition offset]; omit for no ctts box. */
  ctts?: [number, number][];
  /** ctts entries on the audio track as [sample count, composition offset]; omit for no ctts box. */
  audioCtts?: [number, number][];
  /** Omit for no audio track. */
  audio?: Audio;
  /** mvhd timescale, which every duration below is in; defaults to 1000. */
  movieTimescale?: number;
  /** Video tkhd track_ID; defaults to 1. */
  trackId?: number;
  stss?: number[];
}
interface Audio {
  /** elst media_time in audio ticks: the encoder delay the edit skips. */
  delay: number;
  /** Audio mdhd timescale; defaults to the sampling rate, 44100, which is what
   * ffmpeg writes. The stts deltas scale with it: the same 1024-sample frames
   * timed on that clock. */
  timescale?: number;
  /** elst segment_duration in movie ticks; defaults to the video track's duration. */
  segment?: number;
  /** tkhd duration in movie ticks; defaults to `segment`, as ffmpeg 7 and later write it. */
  trackDuration?: number;
  /** Audio media duration in audio ticks; defaults to the delay plus the whole segment. */
  mediaTicks?: number;
  /** Audio ticks the stts box accounts for; defaults to the media duration. */
  timingTicks?: number;
  /** Full AAC packet duration in media ticks, before any short final packet. */
  frameTicks?: number;
  /** elst media_rate_integer. */
  rate?: number;
  /** The sample entry: its type and the boxes after its 28 fixed bytes. Defaults
   * to ffmpeg's `mp4a` with an AAC-LC `esds`. The entry's own rate field always
   * says 44.1 kHz; the inspector reads the rate from the `esds`. */
  entry?: { type: string; description?: Buffer };
  /** Audio tkhd track_ID; defaults to 2. */
  trackId?: number;
  flags?: number;
}

function mp4({ edit, ctts, audio, audioCtts, movieTimescale = TIMESCALE, trackId = 1, stss }: Fixture = {}): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  // The video track's duration in movie ticks: 2 seconds.
  const videoDuration = (duration * movieTimescale) / TIMESCALE;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  const segment = audio?.segment ?? videoDuration;
  const audioTimescale = audio?.timescale ?? AUDIO_TIMESCALE;
  const audioMedia = audio
    ? audio.mediaTicks ?? audio.delay + (segment * audioTimescale) / movieTimescale
    : 0;
  const frameTicks = audio?.frameTicks ??
    Math.round((AAC_FRAME_TICKS * audioTimescale) / AUDIO_TIMESCALE);
  const audioSamples = audio ? Math.ceil(audioMedia / frameTicks) : 0;
  const audioSizes = Array<number>(audioSamples).fill(AUDIO_SAMPLE_BYTES);
  const audioTimingTicks = audio?.timingTicks ?? audioMedia;
  const audioFrames = Math.floor(audioTimingTicks / frameTicks);
  const audioRemainder = audioTimingTicks % frameTicks;
  end += audioSamples * AUDIO_SAMPLE_BYTES;
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  // ffmpeg 4 writes the whole audio media duration into the audio tkhd, which
  // then sets the movie duration; ffmpeg 7 and later write the edit's own duration.
  const movieDuration = audio ? Math.max(videoDuration, audio.trackDuration ?? segment) : videoDuration;
  const mvhd = box(
    "mvhd",
    u32(0, 0, 0, movieTimescale, movieDuration, 0x10000, 0x01000000, 0, 0),
    u32(...MATRIX),
    // next_track_ID past every track_ID in use, as ffmpeg writes it.
    u32(0, 0, 0, 0, 0, 0, Math.max(trackId, audio ? (audio.trackId ?? 2) : 0) + 1),
  );
  const tkhd = box(
    "tkhd",
    u32(1 /* enabled */, 0, 0, trackId, 0, videoDuration),
    u32(0, 0, 0, 0),
    u32(...MATRIX),
    u32(WIDTH << 16, HEIGHT << 16),
  );
  const edts =
    edit === undefined
      ? []
      : [box("edts", box("elst", u32(0, 1, videoDuration, edit.mediaTime, (edit.rate ?? 1) << 16)))];
  const avc1 = box(
    "avc1",
    u32(0),
    u16(0, 1),
    u16(0, 0),
    u32(0, 0, 0),
    u16(WIDTH, HEIGHT),
    u32(0x480000, 0x480000, 0),
    u16(1),
    Buffer.alloc(32),
    u16(0x18, 0xffff),
    box("avcC", AVC_C),
  );
  const composition = ctts
    ? [box("ctts", u32(0, ctts.length), ...ctts.map(([count, value]) => u32(count, value)))]
    : [];
  const stbl = box(
    "stbl",
    box("stsd", u32(0, 1), avc1),
    box("stts", u32(0, 1, SAMPLES, SAMPLE_TICKS)),
    box("stsz", u32(0, 0, SAMPLES), u32(...sizes)),
    ...composition,
    ...(stss ? [box("stss", u32(0, stss.length), u32(...stss))] : []),
    box("stsc", u32(0, 1, 1, CHUNK_SAMPLES, 1)),
    box("stco", u32(0, chunks.length), u32(...chunks)),
  );
  const trak = box(
    "trak",
    tkhd,
    ...edts,
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0)),
      box("hdlr", u32(0, 0), text("vide"), u32(0, 0, 0)),
      box("minf", box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))), stbl),
    ),
  );
  // One AAC track whose only edit skips the encoder's priming samples, the way
  // ffmpeg writes every MP4 it encodes with AAC audio.
  // ffmpeg's `mp4a` entry carries its config in an `esds`; a test can give
  // another codec's entry its own type and boxes.
  const description = audio?.entry ? audio.entry.description : box("esds", ESDS);
  const audioTrak = audio
    ? box(
        "trak",
        box(
          "tkhd",
          u32(audio.flags ?? 3 /* enabled, in movie */, 0, 0, audio.trackId ?? 2, 0, audio.trackDuration ?? segment),
          u32(0, 0, 0, 0),
          u32(...MATRIX),
          u32(0, 0),
        ),
        box("edts", box("elst", u32(0, 1, segment, audio.delay, (audio.rate ?? 1) << 16))),
        box(
          "mdia",
          box("mdhd", u32(0, 0, 0, audioTimescale, audioMedia), u16(0x55c4, 0)),
          box("hdlr", u32(0, 0), text("soun"), u32(0, 0, 0)),
          box(
            "minf",
            box("smhd", u32(0), u16(0, 0)),
            box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
            box(
              "stbl",
              box(
                "stsd",
                u32(0, 1),
                box(
                  audio.entry?.type ?? "mp4a",
                  u32(0),
                  u16(0, 1),
                  u32(0, 0),
                  u16(2, 16),
                  u16(0, 0),
                  u32(AUDIO_TIMESCALE << 16),
                  ...(description ? [description] : []),
                ),
              ),
              box(
                "stts",
                u32(0, audioRemainder ? 2 : 1),
                u32(audioFrames, frameTicks),
                ...(audioRemainder ? [u32(1, audioRemainder)] : []),
              ),
              ...(audioCtts
                ? [box("ctts", u32(0, audioCtts.length), ...audioCtts.map(([c, o]) => u32(c, o)))]
                : []),
              box(
                "stsz",
                u32(0, 0, audioSamples),
                u32(...audioSizes),
              ),
              box("stsc", u32(0, 1, 1, audioSamples, 1)),
              box("stco", u32(0, 1, audioChunk)),
            ),
          ),
        ),
      )
    : undefined;
  return new Uint8Array(
    Buffer.concat([ftyp, mdat, box("moov", mvhd, trak, ...(audioTrak ? [audioTrak] : []))]),
  );
}

const MEASURED = { mime_type: "video/mp4", width: WIDTH, height: HEIGHT, duration_seconds: 2 };

function refusal(bytes: Uint8Array, code: string, status: number): void {
  try {
    inspectGeneratedMediaBytes(bytes);
    expect.unreachable(`Expected SocialMediaError(${code}, ${status})`);
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediaError);
    expect((error as SocialMediaError).code).toBe(code);
    expect((error as SocialMediaError).status).toBe(status);
  }
}

describe("MP4 edit-list measurement", () => {
  it("measures a track without an edit list", () => {
    expect(inspectGeneratedMediaBytes(mp4())).toEqual(MEASURED);
  });

  it("refuses a sync sample table naming no sample of the track", () => {
    expect(inspectGeneratedMediaBytes(mp4({ stss: [1, SAMPLES] }))).toEqual(MEASURED);
    for (const stss of [[], [0], [SAMPLES + 1], [2, 2], [3, 2]])
      refusal(mp4({ stss }), "SOCIAL_MEDIA_INVALID", 422);
  });

  it("measures the unit-rate edit that starts at media time 0 and has no ctts box", () => {
    // ffmpeg writes exactly this edit list for every encode without B-frames
    // (`-bf 0`, `-profile:v baseline`, `-tune zerolatency`, mpeg4, ...).
    // It delays nothing, so the samples present as they decode.
    expect(inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 } }))).toEqual(MEASURED);
  });

  it("still measures a composition-delay edit whose ctts keeps every sample interval", () => {
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 100 }, ctts: [[SAMPLES, 100]] })),
    ).toEqual(MEASURED);
  });

  it("refuses a zero-delay edit whose ctts moves the first presentation away from 0", () => {
    refusal(mp4({ edit: { mediaTime: 0 }, ctts: [[SAMPLES, 100]] }), "SOCIAL_MEDIA_INVALID", 422);
  });

  it("refuses a track without an edit list whose ctts moves the first presentation away from 0", () => {
    // Without an edit list the media presents from time 0 unchanged (ISO/IEC
    // 14496-12 8.6.6), which is the zero-delay edit above: an offset of 100
    // shows nothing for the first 100 ticks and runs the last frame past the
    // measured 2 s; an offset on one sample leaves a gap and an overlap.
    refusal(mp4({ ctts: [[SAMPLES, 100]] }), "SOCIAL_MEDIA_INVALID", 422);
    refusal(mp4({ ctts: [[1, 0], [1, 500], [SAMPLES - 2, 0]] }), "SOCIAL_MEDIA_INVALID", 422);
  });

  it("still measures a track without an edit list whose ctts offsets are all zero", () => {
    expect(inspectGeneratedMediaBytes(mp4({ ctts: [[SAMPLES, 0]] }))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4({ ctts: [[1, 0], [SAMPLES - 1, 0]] }))).toEqual(MEASURED);
  });

  it("refuses a composition-delay edit without a ctts box", () => {
    refusal(mp4({ edit: { mediaTime: 100 } }), "SOCIAL_MEDIA_INVALID", 422);
  });

  it("still refuses a non-unit edit rate as unsupported", () => {
    refusal(
      mp4({ edit: { mediaTime: 0, rate: 2 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });
});

describe("MP4 audio edit-list measurement", () => {
  // ffmpeg writes one edit on every AAC track it encodes. It starts at the
  // encoder's 1024 priming samples and ends at the last sample, so the movie
  // duration still comes from the video track.
  const DELAY = AUDIO_PRIMING;

  it("measures the edit ffmpeg 7 and later write, with the edit's duration in tkhd", () => {
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY } })),
    ).toEqual(MEASURED);
  });

  it("measures the ffmpeg 4 shape, whose audio tkhd keeps the whole media duration", () => {
    // ceil((1024 + 2 x 44100) x 1000 / 44100) = 2024 movie ticks: the audio
    // track is the longest one, so the movie lasts 2.024 seconds.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, trackDuration: 2024 } }),
      ),
    ).toEqual({ ...MEASURED, duration_seconds: 2.024 });
  });

  it("measures the rounded shape, with the edit one tick under the media end and tkhd one tick over the edit", () => {
    // ffmpeg rounds the edit and the track duration separately; a 22.05 kHz
    // clip rendered through the caption path comes out exactly like this.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 2000, trackDuration: 2001, mediaTicks: 89241 } }),
      ),
    ).toEqual({ ...MEASURED, duration_seconds: 2.001 });
  });

  it("accepts the edit one movie tick short of the media end, as ffmpeg rounds it", () => {
    // (67175 - 1024) ticks is 1500.02 movie ticks; ffmpeg rounds the edit up
    // to 1501, so an edit of 1500 or 1501 covers the same media.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1500, mediaTicks: 67175 } }),
      ),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1501, mediaTicks: 67175 } }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an audio edit two movie ticks short of the media end", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1499, mediaTicks: 67175 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio edit that ends before the last sample", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 1500, mediaTicks: 89224 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio edit that runs past the last sample", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 2002, mediaTicks: 89224 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio edit that claims more than a movie tick past the last sample", () => {
    // The edit ends `segment` movie ticks after it starts, and in samples that
    // end is within one movie tick of the media's own, whichever way ffmpeg
    // rounded it. Counted in movie ticks from the rounded-up length instead,
    // the slack was nearly two: 2002 ms is 1.6 ms past the 2000.385 ms of
    // audio, one tick past the rounded 2001, and it measured. On a movie
    // clock of one tick a second that let an edit claim 4 s for 2.1 s of
    // audio, and with it the movie, 2 s of video, measured 4 s long.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, segment: 2002, trackDuration: 2002, mediaTicks: 89241 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
    refusal(
      mp4({ edit: { mediaTime: 0 }, movieTimescale: 1, audio: { delay: DELAY, segment: 4, trackDuration: 4, mediaTicks: 93634 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
    // The rounding itself stays, as it does for a video track: 2.9 s of audio
    // on that clock is 2 ticks to within the tick.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, movieTimescale: 1, audio: { delay: DELAY, segment: 2, mediaTicks: 128914 } }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an audio edit that starts at the last sample", () => {
    // The edit presents nothing: within the priming bound, it starts where
    // the media ends, so not one sample follows it.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: 2112, mediaTicks: 2112, segment: 1 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("accepts the most priming an AAC-LC encoder skips, and nothing more", () => {
    // 2112 samples is Apple's encoder; fdk-aac skips 2048 and ffmpeg's 1024.
    // The media tick is a sample, as the next test holds.
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 }, audio: { delay: 2112 } })),
    ).toEqual(MEASURED);
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: 2113 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses a trimmed AAC track whose ctts moves audio outside the measured duration", () => {
    // The edit only skips priming, so the samples present as they decode; a
    // composition offset would move the last sample to 221388 ticks, about
    // 5 s at 44.1 kHz, while the movie still measures 2 s. ffmpeg writes no
    // ctts for AAC, so any nonzero offset is a crafted file.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY }, audioCtts: [[87, 0], [1, 132300]] }),
      "SOCIAL_MEDIA_INVALID",
      422,
    );
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY }, audioCtts: [[88, 132300]] }),
      "SOCIAL_MEDIA_INVALID",
      422,
    );
  });

  it("still measures a trimmed AAC track whose ctts offsets are all zero", () => {
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY }, audioCtts: [[88, 0]] }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses a trimmed AAC track whose ctts counts do not cover every sample", () => {
    // The audio branch only checked that every offset is zero, so a ctts
    // table claiming 1 of 88 samples, none of them, or 200 of them still
    // measured — unlike the video branch, which requires the counts to tile
    // exactly every sample.
    for (const audioCtts of [[[1, 0]], [[0, 0]], [[200, 0]]] as [number, number][][])
      refusal(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY }, audioCtts }),
        "SOCIAL_MEDIA_INVALID",
        422,
      );
    // A multi-entry table that covers every sample still measures.
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY }, audioCtts: [[87, 0], [1, 0]] }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an audio edit that skips more than AAC-LC priming, though it ends at the last sample", () => {
    // Each edit presents the whole 2000 movie ticks and stops at the last
    // sample, so it differs from a priming trim only in where it starts: 8
    // seconds in, 10 and 100. The end and the track duration alone cannot
    // tell them apart, so the media before the edit would go unheard.
    for (const delay of [353824, 441000, 4410000])
      refusal(
        mp4({ edit: { mediaTime: 0 }, audio: { delay } }),
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
  });

  it("refuses an audio edit timed on a clock that is not the sampling rate", () => {
    // The priming bound counts samples, and a media tick is one only while
    // the track's timescale is the codec's sampling rate, as ffmpeg writes
    // it. On a coarser clock the same 2112 ticks are seconds of audio. Both
    // files are real ones, retimed by hand: 26 seconds of frames on a 100 Hz
    // clock, which the edit enters 2042 ticks in, 20 seconds of audio later,
    // and 2 seconds of them on a 1000 Hz clock, entered 1985 ticks in, with
    // 2 seconds skipped and 19 ms presented. Each measured as a 2 s clip
    // until the clock was tied to the rate; ffmpeg's own files all keep it.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { timescale: 100, delay: 2042, mediaTicks: 2242 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
    refusal(
      mp4({
        edit: { mediaTime: 0 },
        audio: { timescale: 1000, delay: 1985, mediaTicks: 2004, segment: 19, trackDuration: 19 },
      }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("measures 960-sample AAC frames when the codec declares short frames", () => {
    const frame960 = Buffer.from(ESDS);
    frame960[27] |= 0x04; // AAC-LC GASpecificConfig.frameLengthFlag
    const audio = { delay: 960, frameTicks: 960 };
    expect(inspectGeneratedMediaBytes(mp4({
      audio: { ...audio, entry: { type: "mp4a", description: box("esds", frame960) } },
    }))).toEqual(MEASURED);
    refusal(mp4({ audio }), "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED", 415);
  });

  it("reads the sampling rate from the AudioSpecificConfig", () => {
    // The four bits after the audio object type select it (ISO 14496-3): 7 is
    // 22050 Hz. That is the rate the decoder uses, so it is the one compared
    // to the timescale; the sample entry's own rate field says 44100 here and
    // is not consulted.
    const aac22050 = Buffer.from(ESDS);
    aac22050[26] = 0x13;
    aac22050[27] = 0x90;
    const entry = { type: "mp4a", description: box("esds", aac22050) };
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, timescale: 22050, frameTicks: 1024, entry } }),
      ),
    ).toEqual(MEASURED);
    // The same track on a 44.1 kHz clock.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, entry } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
    // Reserved indexes 13 and 14, and 15, whose rate is spelled out after it.
    for (const [first, second] of [
      [0x16, 0x90],
      [0x17, 0x10],
      [0x17, 0x90],
    ]) {
      const unread = Buffer.from(ESDS);
      unread[26] = first;
      unread[27] = second;
      refusal(
        mp4({
          edit: { mediaTime: 0 },
          audio: { delay: DELAY, entry: { type: "mp4a", description: box("esds", unread) } },
        }),
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
    }
  });

  it("refuses an audio edit on a track that is not AAC-LC", () => {
    // The bound fits AAC-LC alone. ffmpeg writes an edit list for every audio
    // codec it delays, so the handler does not say which codec's priming, or
    // whether any, the edit skips: here SBR (audio object type 5), MPEG-1
    // audio (objectTypeIndication 0x6b), an encrypted entry, an entry with no
    // `esds` at all, an `esds` that carries a URL or another version, and one
    // whose AudioSpecificConfig is too short to hold a rate.
    // The first byte holds the audio object type and the first three bits of
    // the rate index: 0x2a is object type 5 at the same 44.1 kHz, so the codec
    // alone refuses it.
    const sbr = Buffer.from(ESDS);
    sbr[26] = 0x2a;
    const mpeg1 = Buffer.from(ESDS);
    mpeg1[11] = 0x6b;
    const url = Buffer.from(ESDS_FFMPEG);
    url[11] = 0x40;
    const versioned = Buffer.concat([u32(1), ESDS.subarray(4)]);
    // A DecoderSpecificInfo of one byte: the rate index needs two. Its size
    // byte and the two sizes around it shrink by the byte that is dropped.
    const truncated = Buffer.concat([ESDS.subarray(0, 27), ESDS.subarray(28)]);
    truncated[5] = 0x18;
    truncated[10] = 0x13;
    truncated[25] = 0x01;
    for (const entry of [
      { type: "mp4a", description: box("esds", sbr) },
      { type: "mp4a", description: box("esds", mpeg1) },
      { type: "enca", description: box("esds", ESDS) },
      { type: ".mp3" },
      { type: "mp4a", description: box("esds", url) },
      { type: "mp4a", description: box("esds", versioned) },
      { type: "mp4a", description: box("esds", Buffer.from(truncated)) },
    ])
      refusal(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, entry } }),
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
  });

  it("still measures a non-AAC audio track whose edit delays nothing", () => {
    // ffmpeg writes an edit from media time 0 for the audio codecs it does not
    // delay (alac, PCM). Like a video one, it hides nothing, so it needs no codec.
    // The alac entry carries the config box ffmpeg writes (stereo 44.1 kHz).
    const alac = box(
      "alac",
      Buffer.from("00000000000010000010280a0e02000000004004001588800000ac44", "hex"),
    );
    expect(
      inspectGeneratedMediaBytes(
        mp4({
          edit: { mediaTime: 0 },
          audio: { delay: 0, entry: { type: "alac", description: alac } },
        }),
      ),
    ).toEqual(MEASURED);
  });

  it("reads four-group descriptor sizes and the ES descriptor's optional references", () => {
    // Recorded from ffmpeg 8 encoding 44.1 kHz stereo: it writes every
    // descriptor size as four 7-bit groups.
    const entry = { type: "mp4a", description: box("esds", ESDS_FFMPEG) };
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, entry } })),
    ).toEqual(MEASURED);
    // The same descriptors behind an ES descriptor that names a stream it
    // depends on and one it is synchronised with: two flags and two 2-byte IDs.
    const referenced = Buffer.concat([
      ESDS_FFMPEG.subarray(0, 8), // version, ES_Descriptor tag and first size groups
      Buffer.from([0x29]), // the last group: four bytes longer
      Buffer.from([0x00, 0x01, 0x80 | 0x20, 0x00, 0x02, 0x00, 0x03]),
      ESDS_FFMPEG.subarray(12), // from the DecoderConfigDescriptor on
    ]);
    expect(
      inspectGeneratedMediaBytes(
        mp4({
          edit: { mediaTime: 0 },
          audio: { delay: DELAY, entry: { type: "mp4a", description: box("esds", referenced) } },
        }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses a non-unit audio edit rate", () => {
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, rate: 2 } }),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
  });

  it("refuses an audio tkhd that matches neither the edit nor the media", () => {
    // The media is 2024 movie ticks and the edit 2000, so 2012 is two away from both.
    for (const trackDuration of [1900, 2012, 2022])
      refusal(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, trackDuration } }),
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
  });

  it("still checks an audio track's sample timings against its media duration", () => {
    // The edit fits the 88200 ticks after the delay, but the stts box only
    // accounts for 87152 of them.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: DELAY, timingTicks: 87152 } }),
      "SOCIAL_MEDIA_INVALID",
      422,
    );
  });
});

describe("MP4 track identity", () => {
  it("refuses a zero track_ID", () => {
    refusal(mp4({ trackId: 0 }), "SOCIAL_MEDIA_INVALID", 422);
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: AUDIO_PRIMING, trackId: 0 } }),
      "SOCIAL_MEDIA_INVALID",
      422,
    );
  });

  it("refuses two tracks sharing one track_ID", () => {
    // track_ID is how references name a track (ISO/IEC 14496-12); the
    // audio track reusing the video track's ID leaves that name ambiguous.
    refusal(
      mp4({ edit: { mediaTime: 0 }, audio: { delay: AUDIO_PRIMING, trackId: 1 } }),
      "SOCIAL_MEDIA_INVALID",
      422,
    );
    expect(
      inspectGeneratedMediaBytes(mp4({ edit: { mediaTime: 0 }, audio: { delay: AUDIO_PRIMING, trackId: 7 } })),
    ).toEqual(MEASURED);
  });

  it("refuses a disabled audio track", () => {
    for (const flags of [0, 2])
      refusal(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: AUDIO_PRIMING, flags } }),
        "SOCIAL_MEDIA_INVALID",
        422,
      );
    expect(
      inspectGeneratedMediaBytes(
        mp4({ edit: { mediaTime: 0 }, audio: { delay: AUDIO_PRIMING, flags: 1 } }),
      ),
    ).toEqual(MEASURED);
  });
});
