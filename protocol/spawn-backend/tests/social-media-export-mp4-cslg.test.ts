import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample tables vary: each track
// may carry a `cslg` box summarising its composition timeline.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const AUDIO_SAMPLES = 100;
const WIDTH = 320;
const HEIGHT = 240;
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
// Recorded from `ffmpeg -c:v libx264` (SPS/PPS only; never decoded here).
const AVC_C = Buffer.from(
  "0164000dffe100176764000dacb20283f60220000003002000000781e2854901000668ebc3cb22c0fdf8f800",
  "hex",
);

// An AAC-LC configuration for a 48 kHz stereo track, as ffmpeg lays it out: an
// untrimmed mp4a entry is measured only with one that reads.
const MP4A_ESDS = Buffer.from(
  "00000000038080802200020004808080144015000000000000000000000005808080021190068080800102",
  "hex",
);

function u32(...values: number[]): Buffer {
  const bytes: number[] = [];
  for (const value of values)
    bytes.push(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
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

function mp4(
  videoTables: Buffer[] = [],
  audioTables: Buffer[] = [],
  { videoTimescale = TIMESCALE }: { videoTimescale?: number } = {},
): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  // The video mdhd/stts ticks scale with the track timescale; the movie
  // timescale (mvhd/tkhd/elst) and the measured duration do not.
  const videoTicks = (duration * videoTimescale) / TIMESCALE;
  const videoSampleTicks = (SAMPLE_TICKS * videoTimescale) / TIMESCALE;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  end += AUDIO_SAMPLES * 40;
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  const dinf = box("dinf", box("dref", u32(0, 1), box("url ", u32(1))));
  const movieHeader = Buffer.concat([
    u32(0, 0, 0, TIMESCALE, duration, 0x10000, 0x01000000, 0, 0),
    u32(...MATRIX),
    u32(0, 0, 0, 0, 0, 0, 3),
  ]);
  const trackHeader = (trackId: number, video: boolean) =>
    Buffer.concat([
      u32(3 /* enabled, in movie */, 0, 0, trackId, 0, duration),
      u32(0, 0, 0, video ? 0 : 0x01000000),
      u32(...MATRIX),
      u32(video ? WIDTH << 16 : 0, video ? HEIGHT << 16 : 0),
    ]);
  const header = (type: string, name: string) =>
    box(type, u32(0, 0), text(name), u32(0, 0, 0), Buffer.from([0]));
  const videoTrak = box(
    "trak",
    box("tkhd", trackHeader(1, true)),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, videoTimescale, videoTicks), u16(0x55c4, 0)),
      header("hdlr", "vide"),
      box(
        "minf",
        box("vmhd", u32(1), u16(0, 0, 0, 0)),
        dinf,
        box(
          "stbl",
          box(
            "stsd",
            u32(0, 1),
            box(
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
            ),
          ),
          box("stts", u32(0, 1, SAMPLES, videoSampleTicks)),
          ...videoTables,
          box("stsz", u32(0, 0, SAMPLES), u32(...sizes)),
          box("stsc", u32(0, 1, 1, CHUNK_SAMPLES, 1)),
          box("stco", u32(0, chunks.length), u32(...chunks)),
        ),
      ),
    ),
  );
  const audioTrak = box(
    "trak",
    box("tkhd", trackHeader(2, false)),
    box("edts", box("elst", u32(0, 1, duration, 0, 0x10000))),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, 48000, 96000), u16(0x55c4, 0)),
      header("hdlr", "soun"),
      box(
        "minf",
        box("smhd", u32(0), u16(0, 0)),
        dinf,
        box(
          "stbl",
          box(
            "stsd",
            u32(0, 1),
            box(
              "mp4a",
              u32(0),
              u16(0, 1),
              // QuickTime sound sample description version/revision, then
              // vendor; version 0 is the plain 28-byte record.
              u16(0, 0),
              u32(0),
              u16(2, 16, 0, 0),
              u32(48000 << 16),
              box("esds", MP4A_ESDS),
            ),
          ),
          box("stts", u32(0, 1, AUDIO_SAMPLES, 960)),
          ...audioTables,
          box("stsz", u32(0, 0, AUDIO_SAMPLES), u32(...Array(AUDIO_SAMPLES).fill(40))),
          box("stsc", u32(0, 1, 1, AUDIO_SAMPLES, 1)),
          box("stco", u32(0, 1, audioChunk)),
        ),
      ),
    ),
  );
  return new Uint8Array(
    Buffer.concat([ftyp, mdat, box("moov", box("mvhd", movieHeader), videoTrak, audioTrak)]),
  );
}

const MEASURED = { mime_type: "video/mp4", width: WIDTH, height: HEIGHT, duration_seconds: 2 };

// ISO/IEC 14496-12 CompositionToDecodeBox: flags 0, then five signed
// fields, 32-bit in version 0 and 64-bit in version 1 (for composition
// times past the signed 32-bit range). least/greatest are the
// smallest/largest composition offset in the track's ctts (all zero when
// there is no ctts), compositionStartTime the smallest computed
// composition time of any sample, and compositionEndTime the largest
// computed composition time plus that sample's composition duration (0
// when unknown). The shift is not added to those times: it is a value
// which, if added to the composition times, would keep every one at or
// after its decode time, so any shift at or above -least reads, with the
// start/end still naming the unshifted composition timeline.
function cslg(
  shift: number,
  least: number,
  greatest: number,
  start: number,
  end: number,
  version = 0,
  flags = 0,
): Buffer {
  if (version !== 1)
    return box("cslg", u32((version << 24) | flags, shift, least, greatest, start, end));
  const fields = Buffer.alloc(40);
  [shift, least, greatest, start, end].forEach((value, i) =>
    fields.writeBigInt64BE(BigInt(value), i * 8),
  );
  return box("cslg", u32((version << 24) | flags), fields);
}
// The fixture tracks have no ctts, so every composition offset is 0: the
// video samples compose from 0 to SAMPLES * SAMPLE_TICKS, the audio samples
// from 0 to AUDIO_SAMPLES * 960.
const VIDEO_CSLG = () => cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS);
const AUDIO_CSLG = () => cslg(0, 0, 0, 0, AUDIO_SAMPLES * 960);
function ctts(entries: [count: number, offset: number][]): Buffer {
  return box("ctts", u32(0, entries.length), ...entries.map(([count, offset]) => u32(count, offset)));
}

function refusal(bytes: Uint8Array): void {
  try {
    inspectGeneratedMediaBytes(bytes);
    expect.unreachable("Expected SocialMediaError(SOCIAL_MEDIA_INVALID, 422)");
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediaError);
    expect((error as SocialMediaError).code).toBe("SOCIAL_MEDIA_INVALID");
    expect((error as SocialMediaError).status).toBe(422);
  }
}

describe("MP4 composition to decode (cslg) measurement", () => {
  it("measures tracks whose cslg summarises their composition timeline", () => {
    expect(inspectGeneratedMediaBytes(mp4([VIDEO_CSLG()]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [AUDIO_CSLG()]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([VIDEO_CSLG()], [AUDIO_CSLG()]))).toEqual(MEASURED);
    // compositionEndTime 0 means the end is unknown, not that it is 0.
    expect(inspectGeneratedMediaBytes(mp4([cslg(0, 0, 0, 0, 0)]))).toEqual(MEASURED);
    // A ctts of zero offsets reads the same as no ctts.
    expect(
      inspectGeneratedMediaBytes(mp4([ctts([[SAMPLES, 0]]), VIDEO_CSLG()])),
    ).toEqual(MEASURED);
    // A positive shift only has to clear -least; the start/end it sits
    // beside still name the unshifted composition timeline.
    expect(
      inspectGeneratedMediaBytes(mp4([cslg(SAMPLE_TICKS, 0, 0, 0, SAMPLES * SAMPLE_TICKS)])),
    ).toEqual(MEASURED);
  });

  it("measures a short track that needs a 64-bit composition end", () => {
    // Two seconds on a 1.1 GHz track timescale ends at 2.2e9 ticks, past
    // the signed 32-bit range a version 0 cslg can name.
    const videoTimescale = 1_100_000_000;
    expect(
      inspectGeneratedMediaBytes(
        mp4([cslg(0, 0, 0, 0, 2 * videoTimescale, 1)], [], { videoTimescale }),
      ),
    ).toEqual(MEASURED);
    // Version 1 also reads at ordinary magnitudes, on either track.
    expect(
      inspectGeneratedMediaBytes(mp4([cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS, 1)])),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([], [cslg(0, 0, 0, 0, AUDIO_SAMPLES * 960, 1)])),
    ).toEqual(MEASURED);
  });

  it("refuses a cslg that disagrees with the track it summarises", () => {
    refusal(mp4([VIDEO_CSLG(), VIDEO_CSLG()]));
    // No ctts means every offset is 0, on either bound.
    refusal(mp4([cslg(0, 50, 50, 0, SAMPLES * SAMPLE_TICKS)]));
    refusal(mp4([cslg(0, 0, 50, 0, SAMPLES * SAMPLE_TICKS)]));
    refusal(mp4([ctts([[SAMPLES, 0]]), cslg(0, 0, 50, 0, SAMPLES * SAMPLE_TICKS)]));
    // least above greatest names no offset range.
    refusal(mp4([cslg(0, 50, 0, 0, SAMPLES * SAMPLE_TICKS)]));
    // A shift that would move a composition time before its decode time.
    refusal(mp4([cslg(-1, 0, 0, 0, SAMPLES * SAMPLE_TICKS)]));
    // The first sample composes at 0, not later or earlier.
    refusal(mp4([cslg(0, 0, 0, SAMPLE_TICKS, SAMPLES * SAMPLE_TICKS)]));
    refusal(mp4([cslg(0, 0, 0, -SAMPLE_TICKS, SAMPLES * SAMPLE_TICKS)]));
    // The last sample composes at (SAMPLES - 1) * SAMPLE_TICKS for a
    // positive duration, so a known end at or before that does not read.
    refusal(mp4([cslg(0, 0, 0, 0, (SAMPLES - 1) * SAMPLE_TICKS)]));
    refusal(mp4([cslg(0, 0, 0, 0, -1)]));
    // A known end is exact, not merely past the last composition time:
    // one tick into the last sample, one tick past its end, and an
    // arbitrarily large end all name an end this track does not have.
    refusal(mp4([cslg(0, 0, 0, 0, (SAMPLES - 1) * SAMPLE_TICKS + 1)]));
    refusal(mp4([cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS + 1)]));
    refusal(mp4([cslg(0, 0, 0, 0, 2 ** 31 - 1)]));
    refusal(mp4([cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS - 1)]));
    // The shift is not added to the start/end: a summary shifted by it
    // names composition times this track does not have.
    refusal(
      mp4([cslg(SAMPLE_TICKS, 0, 0, SAMPLE_TICKS, (SAMPLES + 1) * SAMPLE_TICKS)]),
    );
    // The audio track is summarised by its own timeline, not the video's.
    refusal(mp4([], [VIDEO_CSLG()]));
  });

  it("refuses a cslg that does not tile its box", () => {
    // Unknown version and nonzero flags, at either field width.
    refusal(mp4([cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS, 2)]));
    refusal(mp4([cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS, 0, 1)]));
    refusal(mp4([cslg(0, 0, 0, 0, SAMPLES * SAMPLE_TICKS, 1, 1)]));
    // A version 1 box holding only version 0 width fields, and a
    // version 0 box holding version 1 width fields.
    refusal(mp4([box("cslg", u32(0x01000000, 0, 0, 0, 0, SAMPLES * SAMPLE_TICKS))]));
    refusal(
      mp4([box("cslg", u32(0), Buffer.alloc(40))]),
    );
    // Truncated field and trailing byte.
    refusal(mp4([box("cslg", u32(0, 0, 0, 0, 0))]));
    refusal(mp4([box("cslg", u32(0, 0, 0, 0, 0, SAMPLES * SAMPLE_TICKS), Buffer.from([0]))]));
    // Too short to hold version/flags and the five fields.
    refusal(mp4([box("cslg", u32(0))]));
  });
});
