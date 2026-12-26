import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample tables vary: each track
// may carry a `stz2` box restating its sample sizes compactly.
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
const VIDEO_SIZES = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
const AUDIO_SIZES = Array(AUDIO_SAMPLES).fill(40);

// ISO/IEC 14496-12 CompactSampleSizeBox: version/flags, three reserved
// bytes and a field_size byte (4, 8 or 16), then sample_count and that
// many sample sizes packed at field_size bits each, most significant
// first; a 4-bit table with an odd count pads the last byte's low nibble.
function stz2(
  sizes: number[],
  options: {
    fieldSize?: number;
    versionFlags?: number;
    reserved?: number;
    sampleCount?: number;
    padNibble?: number;
    trailing?: number;
  } = {},
): Buffer {
  const fieldSize = options.fieldSize ?? 8;
  const parts = [
    u32(options.versionFlags ?? 0),
    Buffer.from([
      ((options.reserved ?? 0) >> 16) & 255,
      ((options.reserved ?? 0) >> 8) & 255,
      (options.reserved ?? 0) & 255,
      fieldSize,
    ]),
    u32(options.sampleCount ?? sizes.length),
  ];
  if (fieldSize === 4) {
    const packed: number[] = [];
    for (let i = 0; i < sizes.length; i += 2)
      packed.push(
        (sizes[i] << 4) |
          (i + 1 < sizes.length ? sizes[i + 1] : (options.padNibble ?? 0)),
      );
    parts.push(Buffer.from(packed));
  } else if (fieldSize === 16) parts.push(u16(...sizes));
  else parts.push(Buffer.from(sizes));
  if (options.trailing) parts.push(Buffer.alloc(options.trailing));
  return box("stz2", ...parts);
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

describe("MP4 compact sample sizes (stz2) measurement", () => {
  it("measures tracks whose stz2 restates the stsz sizes", () => {
    expect(inspectGeneratedMediaBytes(mp4([stz2(VIDEO_SIZES)]))).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([stz2(VIDEO_SIZES, { fieldSize: 16 })])),
    ).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [stz2(AUDIO_SIZES)]))).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([stz2(VIDEO_SIZES)], [stz2(AUDIO_SIZES)])),
    ).toEqual(MEASURED);
  });

  it("refuses a stz2 whose sizes disagree with stsz", () => {
    // One sample a byte larger in the compact table: a reader that
    // takes stz2 over stsz slices every later sample differently.
    const video = [...VIDEO_SIZES];
    video[3] += 1;
    refusal(mp4([stz2(video)]));
    const audio = [...AUDIO_SIZES];
    audio[AUDIO_SAMPLES - 1] = 39;
    refusal(mp4([], [stz2(audio)]));
    // A zero size is not the size stsz records either.
    const zeroed = [...VIDEO_SIZES];
    zeroed[0] = 0;
    refusal(mp4([stz2(zeroed)]));
  });

  it("refuses a stz2 naming a different sample count", () => {
    refusal(mp4([stz2(VIDEO_SIZES.slice(0, SAMPLES - 1))]));
    refusal(mp4([stz2([...VIDEO_SIZES, 60])]));
    refusal(mp4([stz2(VIDEO_SIZES, { sampleCount: SAMPLES + 1 })]));
    refusal(mp4([], [stz2(VIDEO_SIZES)]));
  });

  it("refuses a stz2 that does not read as a compact size table", () => {
    // field_size is 4, 8 or 16; anything else packs no known width.
    refusal(mp4([stz2(VIDEO_SIZES, { fieldSize: 0 })]));
    refusal(mp4([stz2(VIDEO_SIZES, { fieldSize: 5 })]));
    refusal(mp4([stz2(VIDEO_SIZES, { fieldSize: 32 })]));
    // Version, flags and the reserved bytes are all zero.
    refusal(mp4([stz2(VIDEO_SIZES, { versionFlags: 1 << 24 })]));
    refusal(mp4([stz2(VIDEO_SIZES, { versionFlags: 1 })]));
    refusal(mp4([stz2(VIDEO_SIZES, { reserved: 1 })]));
    // The packed entries tile the box exactly: no trailing bytes.
    refusal(mp4([stz2(VIDEO_SIZES, { trailing: 1 })]));
    refusal(mp4([stz2(VIDEO_SIZES, { fieldSize: 16, trailing: 2 })]));
    // A 4-bit table packs two sizes per byte; these read as 15s, not
    // the sizes stsz records.
    refusal(mp4([stz2(Array(SAMPLES).fill(15), { fieldSize: 4 })]));
    // Fewer packed bytes than sample_count names is truncated.
    refusal(mp4([stz2(VIDEO_SIZES.slice(0, SAMPLES - 1), { sampleCount: SAMPLES })]));
    // At most one compact table per track.
    refusal(mp4([stz2(VIDEO_SIZES), stz2(VIDEO_SIZES)]));
  });
});
