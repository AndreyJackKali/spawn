import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the media boxes vary: each track
// may carry an `elng` box naming its language more precisely than the
// packed code in `mdhd`.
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

function mp4(videoMedia: Buffer[] = [], audioMedia: Buffer[] = []): Uint8Array {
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
      ...videoMedia,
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
      ...audioMedia,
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
    Buffer.concat([ftyp, mdat, box("moov", box("mvhd", movieHeader), videoTrak, audioTrak)]),
  );
}

const MEASURED = { mime_type: "video/mp4", width: WIDTH, height: HEIGHT, duration_seconds: 2 };
// ISO/IEC 14496-12 ExtendedLanguageTagBox: a full box (version/flags
// zero) whose only field is `extended_language`, a null-terminated
// UTF-8 string holding an RFC 5646 (BCP 47) language tag. It sits in
// `mdia` and refines the packed language code in `mdhd`; a player
// picking a track by language reads this tag when it is present.
function elng(
  tag: string | Buffer,
  options: { versionFlags?: number; terminated?: boolean; trailing?: Buffer } = {},
): Buffer {
  const body = typeof tag === "string" ? Buffer.from(tag, "utf8") : tag;
  return box(
    "elng",
    u32(options.versionFlags ?? 0),
    body,
    options.terminated === false ? Buffer.alloc(0) : Buffer.from([0]),
    options.trailing ?? Buffer.alloc(0),
  );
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

describe("MP4 extended language tag (elng) measurement", () => {
  it("measures tracks whose elng names a language tag", () => {
    expect(inspectGeneratedMediaBytes(mp4([elng("en")]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([elng("en-US")]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [elng("zh-Hant-TW")]))).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([elng("de-CH-1901")], [elng("es-419")])),
    ).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([elng("x-private")]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [elng("und")]))).toEqual(MEASURED);
  });

  it("refuses an elng whose tag does not read as BCP 47", () => {
    // No tag at all, and a tag that is not null-terminated, name no
    // language a reader can take from the box.
    refusal(mp4([elng("")]));
    refusal(mp4([elng("en", { terminated: false })]));
    // Bytes after the terminator are a second, unread string.
    refusal(mp4([elng("en", { trailing: Buffer.from("fr\0", "latin1") })]));
    refusal(mp4([elng("en", { trailing: Buffer.from([0]) })]));
    // Subtags are 1-8 letters/digits joined by single hyphens, and the
    // primary subtag is a language (2-8 letters) or a grandfathered /
    // private-use marker.
    refusal(mp4([elng("en--US")]));
    refusal(mp4([elng("-en")]));
    refusal(mp4([elng("en-")]));
    refusal(mp4([elng("en_US")]));
    refusal(mp4([elng("englishhh-US")]));
    refusal(mp4([elng("en-123456789")]));
    refusal(mp4([elng("e")]));
    refusal(mp4([elng("123")]));
    refusal(mp4([elng("en US")]));
    // The tag is UTF-8 text, not arbitrary bytes: a lone continuation
    // byte and an embedded NUL both break the string.
    refusal(mp4([elng(Buffer.from([0x65, 0x6e, 0x80]))]));
    refusal(mp4([elng(Buffer.from("en\0fr", "latin1"))]));
  });

  it("refuses an elng that does not read as a full box", () => {
    // Version and flags are zero.
    refusal(mp4([elng("en", { versionFlags: 1 << 24 })]));
    refusal(mp4([elng("en", { versionFlags: 1 })]));
    // At most one extended language tag per track: two tags name two
    // languages for the same media.
    refusal(mp4([elng("en"), elng("fr")]));
    refusal(mp4([], [elng("en"), elng("en")]));
  });
});
