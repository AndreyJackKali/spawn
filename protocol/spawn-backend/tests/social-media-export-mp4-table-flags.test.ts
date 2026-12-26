import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the version/flags word of the
// sample-table and data-reference full boxes varies.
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

type Flagged = "dref" | "stsd" | "stts" | "stsz" | "stsc" | "stco" | "co64";

function mp4(flagged?: Flagged, flags = 1): Uint8Array {
  const word = (type: Flagged) => (type === flagged ? flags : 0);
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
  const dinf = box("dinf", box("dref", u32(word("dref"), 1), box("url ", u32(1))));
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
  const header = (type: string, name: string) =>
    box(
      "hdlr",
      u32(0, 0),
      text(type),
      u32(0, 0, 0),
      text(name),
      Buffer.from([0]),
    );
  const offsets =
    flagged === "co64"
      ? box(
          "co64",
          u32(word("co64"), chunks.length),
          ...chunks.map((chunk) => u32(0, chunk)),
        )
      : box("stco", u32(word("stco"), chunks.length), u32(...chunks));
  const video = box(
    "trak",
    box("tkhd", trackHeader(1, duration, true)),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0)),
      header("vide", "VideoHandler"),
      box(
        "minf",
        dinf,
        box(
          "stbl",
          box(
            "stsd",
            u32(word("stsd"), 1),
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
          box("stts", u32(word("stts"), 1, SAMPLES, SAMPLE_TICKS)),
          box("stsz", u32(word("stsz"), 0, SAMPLES), u32(...sizes)),
          box("stsc", u32(word("stsc"), 1, 1, CHUNK_SAMPLES, 1)),
          offsets,
        ),
      ),
    ),
  );
  const audio = box(
    "trak",
    box("tkhd", trackHeader(2, 93, false)),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, 44100, 4096), u16(0x15c7, 0)),
      header("soun", "SoundHandler"),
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
              u32(44100 << 16),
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

describe("MP4 sample-table full-box flags", () => {
  it("accepts the zero flags real encoders write", () => {
    // Measured on ffmpeg libx264+AAC output: dref, stsd, stts, stsc,
    // stsz and stco all carry version 0 and flags 0 in both tracks.
    expect(inspectGeneratedMediaBytes(mp4())).toMatchObject({
      mime_type: "video/mp4",
      width: WIDTH,
      height: HEIGHT,
      duration_seconds: 2,
    });
  });

  it("refuses a sample-table or data-reference box with flags set", () => {
    // ISO/IEC 14496-12 defines no flags for dref, stsd, stts, stsz,
    // stsc, stco or co64: the three flag bytes are reserved and 0.
    // The inspector reads only the version byte, so a box claiming
    // undefined flag semantics still measures as valid video/mp4.
    for (const flagged of [
      "dref",
      "stsd",
      "stts",
      "stsz",
      "stsc",
      "stco",
      "co64",
    ] as const)
      for (const flags of [1, 0x800000, 0xffffff])
        expect(
          () => inspectGeneratedMediaBytes(mp4(flagged, flags)),
          `${flagged} flags ${flags.toString(16)}`,
        ).toThrow(SocialMediaError);
  });
});
