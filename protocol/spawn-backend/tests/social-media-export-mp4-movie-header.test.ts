import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track whose samples sit in
// one mdat. Only the mvhd record varies.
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

// The version 0 mvhd ffmpeg writes (measured on libx264+AAC output: rate
// 1.0, volume 1.0, reserved and pre_defined zero, identity matrix,
// next_track_ID one past the largest track_ID). Version 1 widens the
// creation/modification times and the duration to 64 bits.
const movieHeader = (duration: number, version = 0) =>
  version === 0
    ? Buffer.concat([
        u32(0, 0, 0, TIMESCALE, duration, 0x10000, 0x01000000, 0, 0),
        u32(...MATRIX),
        u32(0, 0, 0, 0, 0, 0, 2),
      ])
    : Buffer.concat([
        u32(0x01000000, 0, 0, 0, 0, TIMESCALE, 0, duration, 0x10000, 0x01000000, 0, 0),
        u32(...MATRIX),
        u32(0, 0, 0, 0, 0, 0, 2),
      ]);

function mp4(header: Buffer = movieHeader(SAMPLES * SAMPLE_TICKS)): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  const dinf = box("dinf", box("dref", u32(0, 1), box("url ", u32(1))));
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
      box(
        "hdlr",
        u32(0, 0),
        text("vide"),
        u32(0, 0, 0),
        text("VideoHandler"),
        Buffer.from([0]),
      ),
      box(
        "minf",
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
  return new Uint8Array(
    Buffer.concat([ftyp, mdat, box("moov", box("mvhd", header), trak)]),
  );
}

const mutated = (header: Buffer, at: number, value: number) => {
  const bytes = Buffer.from(header);
  bytes[at] = value;
  return bytes;
};
const word = (header: Buffer, at: number, value: number) => {
  const bytes = Buffer.from(header);
  bytes.writeUInt32BE(value >>> 0, at);
  return bytes;
};

describe("MP4 movie header", () => {
  it("accepts the mvhd records real encoders write", () => {
    const duration = SAMPLES * SAMPLE_TICKS;
    for (const bytes of [
      mp4(),
      // Version 1, with 64-bit times and duration.
      mp4(movieHeader(duration, 1)),
      // A preferred rate other than 1.0 and a muted preferred volume are
      // the record's own choices, as is a next_track_ID past the tracks
      // present or all ones for unknown (ISO/IEC 14496-12).
      mp4(word(movieHeader(duration), 20, 0x8000)),
      mp4(mutated(movieHeader(duration), 24, 0)),
      mp4(word(movieHeader(duration), 96, 99)),
      mp4(word(movieHeader(duration), 96, 0xffffffff)),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "video/mp4",
        width: WIDTH,
        height: HEIGHT,
        duration_seconds: 2,
      });
  });

  it("refuses an mvhd record that does not read", () => {
    const header = movieHeader(SAMPLES * SAMPLE_TICKS);
    for (const bytes of [
      // The flags are defined as 0, and the record is exactly 100 bytes
      // (112 in version 1): a short or trailing record does not read.
      mp4(mutated(header, 3, 1)),
      mp4(header.subarray(0, 96)),
      mp4(Buffer.concat([header, u32(0)])),
      // A preferred rate of zero or below plays nothing, and a negative
      // preferred volume is not a volume.
      mp4(word(header, 20, 0)),
      mp4(word(header, 20, 0xffff0000)),
      mp4(mutated(header, 24, 0xff)),
      // The reserved halfword, the two reserved words and the six
      // pre_defined words are defined as 0 (ISO/IEC 14496-12).
      mp4(mutated(header, 27, 1)),
      mp4(mutated(header, 31, 1)),
      mp4(mutated(header, 35, 1)),
      mp4(mutated(header, 72, 1)),
      mp4(mutated(header, 95, 1)),
      // A matrix other than identity transforms the whole movie, which
      // the measurement does not support.
      mp4(word(header, 36, 0)),
      mp4(mutated(header, 71, 1)),
      // next_track_ID is never zero and is larger than every track_ID
      // in use, unless it is all ones.
      mp4(word(header, 96, 0)),
      mp4(word(header, 96, 1)),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
