import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the movie-level boxes vary: the
// moov may carry an `iods` box holding the initial object descriptor
// beside the mvhd, where it shifts no sample offset.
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

function mp4(movieBoxes: Buffer[] = []): Uint8Array {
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
    Buffer.concat([ftyp, mdat, box("moov", box("mvhd", movieHeader), ...movieBoxes, videoTrak, audioTrak)]),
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

// ISO/IEC 14496-12 InitialObjectDescriptorBox: a full box
// (version/flags zero), zero or one in the moov, holding one
// ISO/IEC 14496-1 InitialObjectDescriptor (tag 0x10). The descriptor
// body opens with a 10-bit ObjectDescriptorID, a URL flag, an inline
// profile flag and a reserved nibble of all ones; it then names
// either a URL or the five profile level indications, followed by
// any further descriptors, each tiling what is left. A reader that
// honours the declared profiles can only use a descriptor that
// reads that way.
function descriptor(tag: number, body: Buffer): Buffer {
  // Expandable length: 7-bit groups, most significant first, each but
  // the last flagged 0x80.
  const groups = [body.length & 0x7f];
  for (let rest = body.length >> 7; rest > 0; rest >>= 7)
    groups.unshift((rest & 0x7f) | 0x80);
  return Buffer.concat([Buffer.from([tag, ...groups]), body]);
}
function iods(
  body: Buffer,
  options: { versionFlags?: number; tag?: number; trailing?: Buffer } = {},
): Buffer {
  return box(
    "iods",
    u32(options.versionFlags ?? 0),
    descriptor(options.tag ?? 0x10, body),
    options.trailing ?? Buffer.alloc(0),
  );
}
// ObjectDescriptorID 1, no URL, no inline profiles, reserved 0xf,
// then the OD/scene/audio/visual/graphics profile indications.
const PROFILES = Buffer.from([0x00, 0x4f, 0xff, 0xff, 0xff, 0xff, 0xff]);
// ObjectDescriptorID 1 with the URL flag set, naming "iod" by length.
const URL_BODY = Buffer.from([0x00, 0x6f, 3, ...Buffer.from("iod")]);

describe("MP4 initial object descriptor (iods) measurement", () => {
  it("measures a file whose iods descriptor reads", () => {
    expect(inspectGeneratedMediaBytes(mp4())).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([iods(PROFILES)]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([iods(URL_BODY)]))).toEqual(MEASURED);
    // A further descriptor after the profiles tiles the rest.
    const withEs = Buffer.concat([PROFILES, descriptor(0x03, Buffer.from([0, 1, 0]))]);
    expect(inspectGeneratedMediaBytes(mp4([iods(withEs)]))).toEqual(MEASURED);
  });

  it("refuses an iods descriptor that does not tile the box", () => {
    // The descriptor is an InitialObjectDescriptor, tag 0x10.
    refusal(mp4([iods(PROFILES, { tag: 0x02 })]));
    // Nothing trails the one descriptor.
    refusal(mp4([iods(PROFILES, { trailing: Buffer.from([0]) })]));
    refusal(mp4([iods(PROFILES, { trailing: descriptor(0x03, Buffer.alloc(0)) })]));
    // The five profile indications are all present.
    refusal(mp4([iods(PROFILES.subarray(0, 6))]));
    refusal(mp4([iods(Buffer.from([0x00, 0x4f]))]));
    // A URL body is exactly its length-prefixed string.
    refusal(mp4([iods(Buffer.from([0x00, 0x6f, 4, ...Buffer.from("iod")]))]));
    refusal(mp4([iods(Buffer.from([0x00, 0x6f, 2, ...Buffer.from("iod")]))]));
    // A descriptor after the profiles tiles what is left of the body.
    const dangling = Buffer.concat([PROFILES, Buffer.from([0x03, 9, 0])]);
    refusal(mp4([iods(dangling)]));
  });

  it("refuses an iods that does not read as a full box", () => {
    // Version and flags are zero.
    refusal(mp4([iods(PROFILES, { versionFlags: 1 << 24 })]));
    refusal(mp4([iods(PROFILES, { versionFlags: 1 })]));
    // The reserved nibble after the flags is all ones.
    refusal(mp4([iods(Buffer.from([0x00, 0x40, 0xff, 0xff, 0xff, 0xff, 0xff]))]));
    // Zero or one iods in the moov.
    refusal(mp4([iods(PROFILES), iods(PROFILES)]));
    // No descriptor at all names no profiles.
    refusal(mp4([box("iods", u32(0))]));
  });
});
