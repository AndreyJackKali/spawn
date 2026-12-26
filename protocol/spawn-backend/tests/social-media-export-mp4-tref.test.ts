import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track (track_ID 1) and one
// audio track (track_ID 2) whose samples sit in one mdat. Only the track
// reference boxes vary: each track may carry a `tref` naming the tracks it
// refers to, by reference type.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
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

function mp4(videoRefs: Buffer[] = [], audioRefs: Buffer[] = []): Uint8Array {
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
    ...videoRefs,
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
    ...audioRefs,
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
    Buffer.concat([ftyp, mdat, box("moov", box("mvhd", movieHeader), videoTrak, audioTrak)]),
  );
}

const MEASURED = { mime_type: "video/mp4", width: WIDTH, height: HEIGHT, duration_seconds: 2 };

// ISO/IEC 14496-12 TrackReferenceBox: a container in the track holding one
// box per reference type (`hint`, `cdsc`, `chap`, ...); each such box's
// payload is an array of 32-bit track_IDs the containing track refers to
// under that type.
const reference = (type: string, ...trackIds: number[]) => box(type, u32(...trackIds));
const tref = (...references: Buffer[]) => box("tref", ...references);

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

describe("MP4 track references (tref) measurement", () => {
  it("measures tracks whose tref names tracks by reference type", () => {
    expect(inspectGeneratedMediaBytes(mp4())).toEqual(MEASURED);
    // Each track referring to the other, under one type each.
    expect(
      inspectGeneratedMediaBytes(
        mp4([tref(reference("hint", 2))], [tref(reference("cdsc", 1))]),
      ),
    ).toEqual(MEASURED);
    // The same track named under two different reference types is two
    // references, not a duplicate.
    expect(
      inspectGeneratedMediaBytes(
        mp4([tref(reference("hint", 2), reference("cdsc", 2))]),
      ),
    ).toEqual(MEASURED);
    // A reference type this inspector does not know is read the same way:
    // its payload still has to be track_IDs.
    expect(
      inspectGeneratedMediaBytes(mp4([], [tref(reference("zzzz", 1))])),
    ).toEqual(MEASURED);
    // An empty tref names nothing.
    expect(inspectGeneratedMediaBytes(mp4([tref()]))).toEqual(MEASURED);
  });

  it("refuses a duplicated tref or reference type", () => {
    refusal(mp4([tref(reference("hint", 2)), tref(reference("cdsc", 2))]));
    refusal(mp4([], [tref(reference("cdsc", 1)), tref(reference("cdsc", 1))]));
    // Two boxes of one reference type leave a reader two lists to pick from,
    // even when they name the same track.
    refusal(mp4([tref(reference("hint", 2), reference("hint", 2))]));
    refusal(mp4([], [tref(reference("cdsc", 1), reference("hint", 1), reference("cdsc", 1))]));
  });

  it("refuses a reference that does not name distinct tracks", () => {
    // track_IDs are never zero, alone or after a real one.
    refusal(mp4([tref(reference("hint", 0))]));
    refusal(mp4([], [tref(reference("cdsc", 1, 0))]));
    // The same track twice in one reference.
    refusal(mp4([tref(reference("hint", 2, 2))]));
    refusal(mp4([], [tref(reference("cdsc", 1, 1))]));
  });

  it("refuses a tref whose references do not tile it", () => {
    // A reference naming no track at all.
    refusal(mp4([tref(box("hint"))]));
    // Payloads that are not whole 32-bit track_IDs: half an ID, and an ID
    // plus a trailing half.
    refusal(mp4([tref(box("hint", u16(2)))]));
    refusal(mp4([], [tref(box("cdsc", u32(1), u16(0)))]));
    // A trailing fragment too short to be a reference box, and a reference
    // box claiming more bytes than the tref holds.
    refusal(mp4([box("tref", reference("hint", 2), u32(12))]));
    refusal(mp4([box("tref", u32(64), text("hint"), u32(2))]));
  });
});
