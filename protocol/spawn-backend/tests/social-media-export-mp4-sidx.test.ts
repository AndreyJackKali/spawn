import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the segment index boxes vary:
// a `sidx` box sits at file level after the moov, where it shifts no
// sample offset.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const VIDEO_CHUNKS = SAMPLES / CHUNK_SAMPLES;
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
function u64(...values: (number | bigint)[]): Buffer {
  return Buffer.concat(
    values.map((value) => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64BE(BigInt(value));
      return bytes;
    }),
  );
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

function mp4(movieBoxes: Buffer[] = [], trackBoxes: Buffer[] = [], topBoxes: Buffer[] = []): Uint8Array {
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
    ...trackBoxes,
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
          box("stsz", u32(0, 0, AUDIO_SAMPLES), u32(...Array(AUDIO_SAMPLES).fill(40))),
          box("stsc", u32(0, 1, 1, AUDIO_SAMPLES, 1)),
          box("stco", u32(0, 1, audioChunk)),
        ),
      ),
    ),
  );
  return new Uint8Array(
    Buffer.concat([ftyp, mdat, box("moov", box("mvhd", movieHeader), ...movieBoxes, videoTrak, audioTrak), ...topBoxes]),
  );
}

const MEASURED = { mime_type: "video/mp4", width: WIDTH, height: HEIGHT, duration_seconds: 2 };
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

// ISO/IEC 14496-12 SegmentIndexBox: a full box (version 0 or 1,
// flags zero) at file level, zero or more, naming the reference
// stream and its timescale, the earliest presentation time and first
// offset (32-bit in version 0, 64-bit in version 1), a zero reserved
// halfword, and reference_count references of twelve bytes each: a
// reference_type bit with a 31-bit referenced_size, a
// subsegment_duration, and the starts_with_SAP / SAP_type /
// SAP_delta_time word. A reader seeking by that index can only use
// one whose references tile it exactly and each name bytes and a
// duration; a reserved word, a zero timescale, or a reference to no
// bytes for no time seeks nowhere it could read.
function sidx(
  options: {
    version?: number;
    flags?: number;
    referenceId?: number;
    timescale?: number;
    reserved?: number;
    count?: number;
    references?: [number, number, number][];
    trailing?: Buffer;
  } = {},
): Buffer {
  const version = options.version ?? 0;
  const references = options.references ?? [
    [4000, 1000, 0x90000000],
    [0x80001000, 1000, 0],
  ];
  const header =
    version === 1
      ? Buffer.concat([u64(0, 0)])
      : u32(0, 0);
  return box(
    "sidx",
    u32((version << 24) | (options.flags ?? 0)),
    u32(options.referenceId ?? 1, options.timescale ?? TIMESCALE),
    header,
    u16(options.reserved ?? 0, options.count ?? references.length),
    ...references.map(([size, duration, sap]) => u32(size, duration, sap)),
    options.trailing ?? Buffer.alloc(0),
  );
}

describe("MP4 segment index box (sidx) measurement", () => {
  it("measures a file whose segment indexes read", () => {
    expect(inspectGeneratedMediaBytes(mp4())).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [], [sidx()]))).toEqual(MEASURED);
    // Version 1 widens the presentation time and first offset.
    expect(
      inspectGeneratedMediaBytes(mp4([], [], [sidx({ version: 1 })])),
    ).toEqual(MEASURED);
    // Zero or more at file level: one index per reference stream.
    expect(
      inspectGeneratedMediaBytes(
        mp4([], [], [sidx(), sidx({ referenceId: 2, timescale: 48000 })]),
      ),
    ).toEqual(MEASURED);
    // A single reference that starts with no SAP also reads.
    expect(
      inspectGeneratedMediaBytes(
        mp4([], [], [sidx({ references: [[1234, 2000, 0]] })]),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses a segment index whose references do not tile it", () => {
    // The count names exactly the references present.
    refusal(mp4([], [], [sidx({ count: 1 })]));
    refusal(mp4([], [], [sidx({ count: 3 })]));
    refusal(mp4([], [], [sidx({ count: 0, references: [] })]));
    refusal(mp4([], [], [sidx({ trailing: u32(0) })]));
    refusal(
      mp4([], [], [sidx({ trailing: Buffer.from([0, 0, 0, 0, 0, 0]) })]),
    );
  });

  it("refuses a segment index that names no stream, time, or bytes", () => {
    // Version is 0 or 1 and flags are zero.
    refusal(mp4([], [], [sidx({ version: 2 })]));
    refusal(mp4([], [], [sidx({ flags: 1 })]));
    // The reference stream and its timescale are named.
    refusal(mp4([], [], [sidx({ referenceId: 0 })]));
    refusal(mp4([], [], [sidx({ timescale: 0 })]));
    // The reserved halfword is zero.
    refusal(mp4([], [], [sidx({ reserved: 1 })]));
    // Each reference names bytes and a duration, whether it points at
    // media or at another index.
    refusal(mp4([], [], [sidx({ references: [[0, 1000, 0]] })]));
    refusal(mp4([], [], [sidx({ references: [[0x80000000, 1000, 0]] })]));
    refusal(mp4([], [], [sidx({ references: [[4000, 0, 0]] })]));
    // No header at all is not a full box.
    refusal(mp4([], [], [box("sidx")]));
    refusal(mp4([], [], [box("sidx", u32(0, 1, TIMESCALE))]));
  });
});
