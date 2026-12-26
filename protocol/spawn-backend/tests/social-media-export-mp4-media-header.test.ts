import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track whose samples sit in
// one mdat, plus an optional sound track timed the same way. Only the
// media-header boxes inside each minf vary.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const WIDTH = 320;
const HEIGHT = 240;
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
// Recorded from `ffmpeg -c:v libx264` (SPS/PPS only; never decoded here).
const AVC_C = Buffer.from(
  "0164000dffe100176764000dacb20283f60220000003002000000781e2854901000668ebc3cb22c0fdf8f800",
  "hex",
);
// The media headers ffmpeg writes: vmhd version 0 flags 1, graphicsmode 0
// (copy), opcolor 0,0,0; smhd version/flags 0, balance 0, reserved 0.
const VMHD = Buffer.from("000000010000000000000000", "hex");
const SMHD = Buffer.from("0000000000000000", "hex");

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

function mp4(videoHeaders: Buffer[] = [], audioHeaders?: Buffer[]): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  if (audioHeaders) end += SAMPLES * 20;
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  const mvhd = box(
    "mvhd",
    u32(0, 0, 0, TIMESCALE, duration, 0x10000, 0x01000000, 0, 0),
    u32(...MATRIX),
    u32(0, 0, 0, 0, 0, 0, 2),
  );
  const dinf = box("dinf", box("dref", u32(0, 1), box("url ", u32(1))));
  const tables = (entry: Buffer, chunkOffsets: number[], sampleSizes: number[]) =>
    box(
      "stbl",
      box("stsd", u32(0, 1), entry),
      box("stts", u32(0, 1, SAMPLES, SAMPLE_TICKS)),
      box("stsz", u32(0, 0, SAMPLES), u32(...sampleSizes)),
      box("stsc", u32(0, 1, 1, CHUNK_SAMPLES, 1)),
      box("stco", u32(0, chunkOffsets.length), u32(...chunkOffsets)),
    );
  const trak = box(
    "trak",
    box(
      "tkhd",
      u32(1 /* enabled */, 0, 0, 1, 0, duration),
      u32(0, 0, 0, 0),
      u32(...MATRIX),
      u32(WIDTH << 16, HEIGHT << 16),
    ),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0)),
      box("hdlr", u32(0, 0), text("vide"), u32(0, 0, 0)),
      box(
        "minf",
        ...videoHeaders,
        dinf,
        tables(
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
          chunks,
          sizes,
        ),
      ),
    ),
  );
  const audioTrak = audioHeaders
    ? box(
        "trak",
        box(
          "tkhd",
          u32(3 /* enabled, in movie */, 0, 0, 2, 0, duration),
          u32(0, 0, 0, 0),
          u32(...MATRIX),
          u32(0, 0),
        ),
        box(
          "mdia",
          box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0)),
          box("hdlr", u32(0, 0), text("soun"), u32(0, 0, 0)),
          box(
            "minf",
            ...audioHeaders,
            dinf,
            tables(
              box(
                "mp4a",
                u32(0),
                u16(0, 1),
                u32(0, 0),
                u16(2, 16),
                u16(0, 0),
                u32(44100 << 16),
                box("esds", MP4A_ESDS),
              ),
              Array.from({ length: SAMPLES / CHUNK_SAMPLES }, (_, i) => audioChunk + i * CHUNK_SAMPLES * 20),
              Array.from({ length: SAMPLES }, () => 20),
            ),
          ),
        ),
      )
    : undefined;
  return new Uint8Array(
    Buffer.concat([ftyp, mdat, box("moov", mvhd, trak, ...(audioTrak ? [audioTrak] : []))]),
  );
}

const mutated = (payload: Buffer, at: number, value: number) => {
  const bytes = Buffer.from(payload);
  bytes[at] = value;
  return bytes;
};

describe("MP4 media header", () => {
  it("accepts the media headers real encoders write, and none at all", () => {
    for (const bytes of [
      mp4(),
      mp4([box("vmhd", VMHD)]),
      // Flags 0 in place of the spec's 1 still reads as the same header.
      mp4([box("vmhd", mutated(VMHD, 3, 0))]),
      mp4([box("vmhd", VMHD)], [box("smhd", SMHD)]),
      // Balance is signed 8.8 fixed point: -1 (full left) to 1 (full right).
      mp4([], [box("smhd", Buffer.from("00000000ff000000", "hex"))]),
      mp4([], [box("smhd", Buffer.from("0000000001000000", "hex"))]),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "video/mp4",
        width: WIDTH,
        height: HEIGHT,
        duration_seconds: 2,
      });
  });

  it("refuses a media header that does not read or contradicts its track", () => {
    for (const bytes of [
      // Two headers, or the other track kind's header, leave the media
      // information describing a track it is not.
      mp4([box("vmhd", VMHD), box("vmhd", VMHD)]),
      mp4([box("smhd", SMHD)]),
      mp4([box("nmhd", u32(0))]),
      mp4([], [box("vmhd", VMHD)]),
      mp4([], [box("smhd", SMHD), box("smhd", SMHD)]),
      // Empty, truncated, and trailing-byte vmhd payloads: the record is
      // exactly version/flags, graphicsmode, and three opcolor values.
      mp4([box("vmhd", Buffer.alloc(0))]),
      mp4([box("vmhd", VMHD.subarray(0, 10))]),
      mp4([box("vmhd", Buffer.concat([VMHD, Buffer.from([0])]))]),
      // A version or flags word no reader defines, and a graphicsmode
      // other than the one transfer mode ISO/IEC 14496-12 defines (copy).
      mp4([box("vmhd", mutated(VMHD, 0, 1))]),
      mp4([box("vmhd", mutated(VMHD, 3, 0xff))]),
      mp4([box("vmhd", mutated(VMHD, 5, 1))]),
      // The same for smhd: exactly version/flags, balance, and a reserved
      // field that must be zero; balance outside -1..1 names no position.
      mp4([], [box("smhd", Buffer.alloc(0))]),
      mp4([], [box("smhd", SMHD.subarray(0, 6))]),
      mp4([], [box("smhd", Buffer.concat([SMHD, Buffer.from([0])]))]),
      mp4([], [box("smhd", mutated(SMHD, 0, 1))]),
      mp4([], [box("smhd", mutated(SMHD, 7, 1))]),
      mp4([], [box("smhd", Buffer.from("0000000001010000", "hex"))]),
      mp4([], [box("smhd", Buffer.from("00000000feff0000", "hex"))]),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
