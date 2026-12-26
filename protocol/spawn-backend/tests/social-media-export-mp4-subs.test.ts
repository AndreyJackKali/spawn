import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample tables vary: each track
// may carry a `subs` box naming sub-sample ranges inside named samples.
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

function mp4(videoTables: Buffer[] = [], audioTables: Buffer[] = []): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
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
      box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0)),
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
          box("stts", u32(0, 1, SAMPLES, SAMPLE_TICKS)),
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

// ISO/IEC 14496-12 SubSampleInformationBox: version 0 or 1, flags 0, an
// entry_count, then per entry a sample_delta (the first is the 1-based
// sample number, later ones the gap to the previous entry), a
// subsample_count, and per sub-sample its size (u16 in version 0, u32 in
// version 1), priority, discardable flag and codec-specific parameters.
type Sub = [size: number, priority?: number, discardable?: number, params?: number];
function subs(
  entries: [delta: number, subsamples: Sub[]][],
  version = 0,
  flags = 0,
  count = entries.length,
): Buffer {
  const parts: Buffer[] = [u32((version << 24) | flags, count)];
  for (const [delta, subsamples] of entries) {
    parts.push(u32(delta), u16(subsamples.length));
    for (const [size, priority = 0, discardable = 0, params = 0] of subsamples)
      parts.push(
        version === 1 ? u32(size) : u16(size),
        Buffer.from([priority, discardable]),
        u32(params),
      );
  }
  return box("subs", ...parts);
}
// Sample 1 is 60 bytes, sample 3 is 80; split both, in version 0.
const videoSubs = () => subs([[1, [[20], [40, 1, 1, 7]]], [2, [[80]]]]);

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

describe("MP4 sub-sample information (subs) measurement", () => {
  it("measures tracks whose subs names real samples and ranges", () => {
    expect(inspectGeneratedMediaBytes(mp4([videoSubs()]))).toEqual(MEASURED);
    // Version 1 carries 32-bit sub-sample sizes.
    expect(
      inspectGeneratedMediaBytes(mp4([subs([[40, [[100]]]], 1)])),
    ).toEqual(MEASURED);
    // A sparse table may start late, skip samples, describe only part of a
    // sample, or name a sample with no sub-samples.
    expect(
      inspectGeneratedMediaBytes(mp4([subs([[39, [[10]]], [1, []]])])),
    ).toEqual(MEASURED);
    // The audio track's samples are 40 bytes each.
    expect(
      inspectGeneratedMediaBytes(mp4([], [subs([[100, [[15], [25]]]])])),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([videoSubs()], [subs([[1, [[40]]]])])),
    ).toEqual(MEASURED);
    // An empty table names nothing.
    expect(inspectGeneratedMediaBytes(mp4([subs([])]))).toEqual(MEASURED);
  });

  it("refuses a subs that does not name the track's samples", () => {
    refusal(mp4([videoSubs(), videoSubs()]));
    // Sample numbers are 1-based and must exist: delta 0, past the last
    // sample, and a gap landing past it all name no sample of this track.
    refusal(mp4([subs([[0, [[10]]]])]));
    refusal(mp4([subs([[SAMPLES + 1, [[10]]]])]));
    refusal(mp4([subs([[SAMPLES, [[10]]], [1, [[10]]]])]));
    refusal(mp4([subs([[1, [[10]]], [0, [[10]]]])]));
    // A video-sized sample number on the audio track is fine, but one past
    // the audio track's own samples is not.
    refusal(mp4([], [subs([[AUDIO_SAMPLES + 1, [[10]]]])]));
  });

  it("refuses sub-sample ranges that do not fit their sample", () => {
    // Sample 1 is 60 bytes: a single range past it, ranges summing past
    // it, and an empty range do not read as its sub-samples.
    refusal(mp4([subs([[1, [[61]]]])]));
    refusal(mp4([subs([[1, [[30], [31]]]])]));
    refusal(mp4([subs([[1, [[0]]]])]));
    // The same 41-byte range fits no 40-byte audio sample.
    refusal(mp4([], [subs([[1, [[41]]]])]));
  });

  it("refuses a subs that does not tile its box", () => {
    // Unknown version and nonzero flags.
    refusal(mp4([subs([[1, [[10]]]], 2)]));
    refusal(mp4([subs([[1, [[10]]]], 0, 1)]));
    // Entry count disagreeing with the entries that follow.
    refusal(mp4([subs([[1, [[10]]]], 0, 0, 2)]));
    refusal(mp4([subs([[1, [[10]]]], 0, 0, 0)]));
    // Truncated entry and trailing byte.
    refusal(mp4([box("subs", u32(0, 1), u32(1))]));
    refusal(mp4([box("subs", u32(0, 1), u32(1), u16(1), u16(10), Buffer.from([0, 0]), u32(0), Buffer.from([0]))]));
    // Too short to hold version/flags and entry_count.
    refusal(mp4([box("subs", u32(0))]));
  });
});
