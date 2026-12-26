import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the user-data boxes vary: a
// `udta` box may sit in the moov beside the mvhd or in the video
// trak, where it shifts no sample offset.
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

function mp4(movieBoxes: Buffer[] = [], trackBoxes: Buffer[] = [], topBoxes: Buffer[] = [], mediaBoxes: Buffer[] = [], infoBoxes: Buffer[] = [], tableBoxes: Buffer[] = []): Uint8Array {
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
      ...mediaBoxes,
      box(
        "minf",
        ...infoBoxes,
        box("vmhd", u32(1), u16(0, 0, 0, 0)),
        dinf,
        box(
          "stbl",
          ...tableBoxes,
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

// ISO/IEC 14496-12 UserDataBox: zero or one in the moov and zero or
// one in each trak (QuickTime also puts one in the mdia), containing
// a list of boxes declaring user
// information about the movie or track. ffmpeg writes the movie's
// metadata as a `meta` box inside the moov's `udta`; QuickTime's
// list may end with a terminating 32-bit zero. A reader honouring
// that information can only use a list whose boxes tile the `udta`
// (apart from that terminator), and two `udta` boxes at one level
// leave it guessing which list declares the movie or track.
function udta(children: Buffer[], trailing?: Buffer): Buffer {
  return box("udta", ...children, trailing ?? Buffer.alloc(0));
}
// The shape ffmpeg writes for `-metadata title=...`: a full-box
// `meta` whose handler names the Apple metadata format, then the
// item list. Only the tiling is read here, not the items.
const FFMPEG_UDTA = udta([
  box(
    "meta",
    u32(0),
    box("hdlr", u32(0, 0), text("mdir"), text("appl"), u32(0, 0), Buffer.from([0])),
    box("ilst", box("\xa9nam", box("data", u32(1, 0), text("hello")))),
  ),
]);
const CPRT = box("cprt", u32(0), u16(0x55c4), text("me"), Buffer.from([0]));

describe("MP4 user data box (udta) measurement", () => {
  it("measures a file whose user data boxes read", () => {
    expect(inspectGeneratedMediaBytes(mp4())).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([FFMPEG_UDTA]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [udta([CPRT])]))).toEqual(MEASURED);
    // One udta in the moov and one in the trak is the quantity allowed.
    expect(inspectGeneratedMediaBytes(mp4([FFMPEG_UDTA], [udta([CPRT])]))).toEqual(
      MEASURED,
    );
    // An empty list declares nothing, and the QuickTime terminating
    // zero after the list is part of the list's own framing.
    expect(inspectGeneratedMediaBytes(mp4([udta([])]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([udta([CPRT], u32(0))]))).toEqual(
      MEASURED,
    );
    expect(inspectGeneratedMediaBytes(mp4([udta([], u32(0))]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [], [], [udta([CPRT])]))).toEqual(
      MEASURED,
    );
    // A child whose own payload ends in a zero word tiles the udta
    // exactly; that word is the child's, not a terminator.
    expect(
      inspectGeneratedMediaBytes(mp4([udta([box("free", u32(0))])])),
    ).toEqual(MEASURED);
  });

  it("refuses a second user data box at one level", () => {
    refusal(mp4([FFMPEG_UDTA, udta([CPRT])]));
    refusal(mp4([], [udta([CPRT]), udta([])]));
    refusal(mp4([], [], [], [udta([CPRT]), udta([])]));
  });

  it("refuses a user data list whose boxes do not tile it", () => {
    // Trailing bytes too short for a box header, and not the
    // terminating zero either.
    refusal(mp4([udta([CPRT], Buffer.from([0, 0, 0]))]));
    refusal(mp4([udta([CPRT], u32(1))]));
    // A child claiming more than the udta holds, and one claiming
    // less than its own header.
    refusal(mp4([udta([], Buffer.concat([u32(64), text("cprt")]))]));
    refusal(mp4([udta([], Buffer.concat([u32(4), text("cprt")]))]));
    // The same inside a trak's udta.
    refusal(mp4([], [udta([CPRT], Buffer.from([0]))]));
  });
});
