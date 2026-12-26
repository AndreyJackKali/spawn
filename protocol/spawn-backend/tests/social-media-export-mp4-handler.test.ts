import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track whose samples sit in
// one mdat, plus an optional sound track timed the same way. Only the
// handler box (hdlr) inside each mdia varies.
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
// The handler record ffmpeg writes: version/flags 0, pre_defined 0, the
// handler type, three reserved words 0, then a NUL-terminated UTF-8 name
// ("VideoHandler" / "SoundHandler").
const handler = (kind: string, name: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([u32(0, 0), text(kind), u32(0, 0, 0), name]);
const named = (kind: string, name: string) =>
  handler(kind, Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0])]));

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

function mp4(videoHandler: Buffer = handler("vide"), audioHandler?: Buffer): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  if (audioHandler) end += SAMPLES * 20;
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  const mvhd = box(
    "mvhd",
    u32(0, 0, 0, TIMESCALE, duration, 0x10000, 0x01000000, 0, 0),
    u32(...MATRIX),
    u32(0, 0, 0, 0, 0, 0, 3),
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
      box("hdlr", videoHandler),
      box(
        "minf",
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
  const audioTrak = audioHandler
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
          box("hdlr", audioHandler),
          box(
            "minf",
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

describe("MP4 handler", () => {
  it("accepts the handler records real encoders write", () => {
    for (const bytes of [
      // No name at all, an empty name, and the names ffmpeg writes.
      mp4(),
      mp4(handler("vide", Buffer.from([0]))),
      mp4(named("vide", "VideoHandler")),
      mp4(named("vide", "VideoHandler"), named("soun", "SoundHandler")),
      // The name is UTF-8, so a non-ASCII name still reads.
      mp4(named("vide", "Vid\u00e9o")),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "video/mp4",
        width: WIDTH,
        height: HEIGHT,
        duration_seconds: 2,
      });
  });

  it("refuses a handler record that does not read", () => {
    const video = named("vide", "VideoHandler");
    for (const bytes of [
      // Empty and truncated: the fixed fields alone are 24 bytes.
      mp4(Buffer.alloc(0)),
      mp4(video.subarray(0, 20)),
      // Version/flags and pre_defined are defined as 0, as are the three
      // reserved words after the handler type.
      mp4(mutated(video, 0, 1)),
      mp4(mutated(video, 3, 1)),
      mp4(mutated(video, 7, 1)),
      mp4(mutated(video, 12, 1)),
      mp4(mutated(video, 23, 1)),
      mp4(named("vide", "VideoHandler"), mutated(named("soun", "SoundHandler"), 3, 1)),
      // The name is a NUL-terminated UTF-8 string: unterminated, garbage
      // after the terminator, and bytes that are not UTF-8 do not read.
      mp4(handler("vide", text("VideoHandler"))),
      mp4(handler("vide", Buffer.concat([text("Video"), Buffer.from([0]), text("junk")]))),
      mp4(handler("vide", Buffer.from([0xff, 0xfe, 0]))),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
