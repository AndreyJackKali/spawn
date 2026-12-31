import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the mdhd records vary.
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

// The mdhd record ffmpeg writes (measured on libx264+AAC output, with an
// `eng` language on the audio track): version 0, flags 0, zero
// creation/modification times, the language packed as three 5-bit values
// (each letter less 0x60: `und` is 0x55c4, `eng` is 0x15c7) behind a zero
// pad bit, and pre_defined 0. Version 1 widens the times and the duration
// to 64 bits.
const language = (code: string) =>
  [...code].reduce((packed, letter) => (packed << 5) | (letter.charCodeAt(0) - 0x60), 0);
const mediaHeader = (
  timescale: number,
  duration: number,
  code = "und",
  version = 0,
) =>
  version === 0
    ? Buffer.concat([
        u32(0, 0, 0, timescale, duration),
        u16(language(code), 0),
      ])
    : Buffer.concat([
        u32(0x01000000, 0, 0, 0, 0, timescale, 0, duration),
        u16(language(code), 0),
      ]);

function mp4(
  videoHeader: Buffer = mediaHeader(TIMESCALE, SAMPLES * SAMPLE_TICKS),
  audioHeader: Buffer = mediaHeader(44100, 4096, "eng"),
): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  end += 4 * 20;
  const ftyp = box("ftyp", text("isom"), u32(0), text("iso2avc1mp41"));
  const mdat = box("mdat", Buffer.alloc(end - 8 - 20 - 8));
  const dinf = box("dinf", box("dref", u32(0, 1), box("url ", u32(1))));
  const movieHeader = Buffer.concat([
    u32(0, 0, 0, TIMESCALE, duration, 0x10000, 0x01000000, 0, 0),
    u32(...MATRIX),
    u32(0, 0, 0, 0, 0, 0, 3),
  ]);
  const trackHeader = (trackId: number, ticks: number, video: boolean) =>
    Buffer.concat([
      u32(3 /* enabled, in movie */, 0, 0, trackId, 0, ticks),
      u32(0, 0, 0, video ? 0 : 0x01000000),
      u32(...MATRIX),
      u32(video ? WIDTH << 16 : 0, video ? HEIGHT << 16 : 0),
    ]);
  const video = box(
    "trak",
    box("tkhd", trackHeader(1, duration, true)),
    box(
      "mdia",
      box("mdhd", videoHeader),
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
  const audio = box(
    "trak",
    box("tkhd", trackHeader(2, 93, false)),
    box(
      "mdia",
      box("mdhd", audioHeader),
      box(
        "hdlr",
        u32(0, 0),
        text("soun"),
        u32(0, 0, 0),
        text("SoundHandler"),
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
              "mp4a",
              u32(0),
              u16(0, 1),
              u32(0, 0),
              u16(2, 16, 0, 0),
              u32(48000 * 65536),
              box("esds", MP4A_ESDS),
            ),
          ),
          box("stts", u32(0, 1, 4, 1024)),
          box("stsz", u32(0, 0, 4), u32(20, 20, 20, 20)),
          box("stsc", u32(0, 1, 1, 4, 1)),
          box("stco", u32(0, 1), u32(audioChunk)),
        ),
      ),
    ),
  );
  return new Uint8Array(
    Buffer.concat([
      ftyp,
      mdat,
      box("moov", box("mvhd", movieHeader), video, audio),
    ]),
  );
}

const mutated = (header: Buffer, at: number, value: number) => {
  const bytes = Buffer.from(header);
  bytes[at] = value;
  return bytes;
};
const halfword = (header: Buffer, at: number, value: number) => {
  const bytes = Buffer.from(header);
  bytes.writeUInt16BE(value, at);
  return bytes;
};

describe("MP4 mdhd record", () => {
  it("accepts the mdhd records real encoders write", () => {
    const duration = SAMPLES * SAMPLE_TICKS;
    for (const bytes of [
      mp4(),
      // Version 1, with 64-bit times and duration.
      mp4(
        mediaHeader(TIMESCALE, duration, "und", 1),
        mediaHeader(44100, 4096, "eng", 1),
      ),
      // Any three lowercase letters pack a language code, and the
      // creation/modification times are the record's own.
      mp4(mediaHeader(TIMESCALE, duration, "zxx")),
      mp4(mutated(mediaHeader(TIMESCALE, duration), 7, 1)),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "video/mp4",
        width: WIDTH,
        height: HEIGHT,
        duration_seconds: 2,
      });
  });

  it("refuses an mdhd record that does not read", () => {
    const duration = SAMPLES * SAMPLE_TICKS;
    const video = mediaHeader(TIMESCALE, duration);
    const audio = mediaHeader(44100, 4096, "eng");
    for (const bytes of [
      // The flags are defined as 0, and the record is exactly 24 bytes
      // (36 in version 1): a trailing record does not read.
      mp4(mutated(video, 3, 1)),
      mp4(Buffer.concat([video, u32(0)])),
      mp4(video, mutated(audio, 3, 1)),
      mp4(
        Buffer.concat([mediaHeader(TIMESCALE, duration, "und", 1), u32(0)]),
      ),
      // The language is a zero pad bit and three 5-bit values, each a
      // lowercase letter less 0x60, so strictly between 1 and 26
      // (ISO/IEC 14496-12, ISO 639-2/T): a set pad bit, a zero value or
      // a value past `z` names no language.
      mp4(halfword(video, 20, 0x8000 | language("und"))),
      mp4(halfword(video, 20, language("und") & ~0x1f)),
      mp4(halfword(video, 20, (27 << 10) | (language("und") & 0x3ff))),
      mp4(video, halfword(audio, 20, 0)),
      // pre_defined is defined as 0.
      mp4(halfword(video, 22, 1)),
      mp4(video, halfword(audio, 22, 1)),
      mp4(halfword(mediaHeader(TIMESCALE, duration, "und", 1), 34, 1)),
      // Only versions 0 and 1 are defined: a version byte past 1 does
      // not read as version 1, on either record layout.
      mp4(mutated(video, 0, 2)),
      mp4(mutated(mediaHeader(TIMESCALE, duration, "und", 1), 0, 2)),
      mp4(video, mutated(audio, 0, 2)),
      // A truncated record does not read, however much of it is left:
      // the refusal is the inspector's own, not a read past the record.
      mp4(video.subarray(0, 23)),
      mp4(video.subarray(0, 20)),
      mp4(mediaHeader(TIMESCALE, duration, "und", 1).subarray(0, 35)),
      mp4(Buffer.alloc(0)),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
