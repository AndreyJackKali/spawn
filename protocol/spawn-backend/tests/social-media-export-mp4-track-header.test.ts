import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the tkhd records vary.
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

// The version 0 tkhd ffmpeg writes (measured on libx264+AAC output: flags
// enabled|in_movie, reserved zero, layer and alternate_group zero, volume
// 0 on the video track and 1.0 on the audio track, identity matrix, the
// video size in 16.16 and zero on the audio track). Version 1 widens the
// creation/modification times and the duration to 64 bits.
const trackHeader = (
  trackId: number,
  duration: number,
  video: boolean,
  version = 0,
) =>
  version === 0
    ? Buffer.concat([
        u32(3 /* enabled, in movie */, 0, 0, trackId, 0, duration),
        u32(0, 0, 0, video ? 0 : 0x01000000),
        u32(...MATRIX),
        u32(video ? WIDTH << 16 : 0, video ? HEIGHT << 16 : 0),
      ])
    : Buffer.concat([
        u32(0x01000003, 0, 0, 0, 0, trackId, 0, 0, duration),
        u32(0, 0, 0, video ? 0 : 0x01000000),
        u32(...MATRIX),
        u32(video ? WIDTH << 16 : 0, video ? HEIGHT << 16 : 0),
      ]);

function mp4(
  videoHeader: Buffer = trackHeader(1, SAMPLES * SAMPLE_TICKS, true),
  audioHeader: Buffer = trackHeader(2, 93, false),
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
  const video = box(
    "trak",
    box("tkhd", videoHeader),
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
  const audio = box(
    "trak",
    box("tkhd", audioHeader),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, 44100, 4096), u16(0x55c4, 0)),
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
const word = (header: Buffer, at: number, value: number) => {
  const bytes = Buffer.from(header);
  bytes.writeUInt32BE(value >>> 0, at);
  return bytes;
};

describe("MP4 track header", () => {
  it("accepts the tkhd records real encoders write", () => {
    const duration = SAMPLES * SAMPLE_TICKS;
    for (const bytes of [
      mp4(),
      // Version 1, with 64-bit times and duration.
      mp4(trackHeader(1, duration, true, 1), trackHeader(2, 93, false, 1)),
      // The in_preview flag, a layer and an alternate_group are the
      // record's own choices, as is a muted audio volume
      // (ISO/IEC 14496-12).
      mp4(word(trackHeader(1, duration, true), 0, 7)),
      mp4(mutated(trackHeader(1, duration, true), 33, 1)),
      mp4(
        trackHeader(1, duration, true),
        mutated(trackHeader(2, 93, false), 36, 0),
      ),
    ])
      expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
        mime_type: "video/mp4",
        width: WIDTH,
        height: HEIGHT,
        duration_seconds: 2,
      });
  });

  it("refuses a tkhd record that does not read", () => {
    const duration = SAMPLES * SAMPLE_TICKS;
    const video = trackHeader(1, duration, true);
    const audio = trackHeader(2, 93, false);
    for (const bytes of [
      // Only the enabled, in_movie and in_preview flag bits are defined,
      // and the record is exactly 84 bytes (96 in version 1): a short or
      // trailing record does not read.
      mp4(word(video, 0, 0x800003)),
      mp4(video.subarray(0, 80)),
      mp4(Buffer.concat([video, u32(0)])),
      mp4(video, word(audio, 0, 0x13)),
      // The reserved word after track_ID, the two reserved words after
      // the duration and the reserved halfword after the volume are
      // defined as 0 (ISO/IEC 14496-12).
      mp4(mutated(video, 19, 1)),
      mp4(mutated(video, 27, 1)),
      mp4(mutated(video, 31, 1)),
      mp4(mutated(video, 39, 1)),
      mp4(video, mutated(audio, 19, 1)),
      // A negative volume is not a volume, on either track.
      mp4(mutated(video, 36, 0xff)),
      mp4(video, mutated(audio, 36, 0xff)),
      // The audio track presents no picture: a size or a matrix other
      // than identity there does not read as the track it declares.
      mp4(video, word(audio, 76, WIDTH << 16)),
      mp4(video, word(audio, 80, HEIGHT << 16)),
      mp4(video, word(audio, 40, 0)),
    ])
      expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);
  });
});
