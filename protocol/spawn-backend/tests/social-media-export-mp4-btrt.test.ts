import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample entries' child boxes
// vary. ffmpeg writes a `btrt` bit-rate box in both entries: in the
// avc1 entry with an average of 0 (unknown) under a nonzero maximum,
// and in the mp4a entry with average equal to maximum.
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

// A BitRateBox (ISO/IEC 14496-12): bufferSizeDB, maxBitrate (the most
// bits in any one-second window) and avgBitrate (the average over the
// whole presentation), each an unsigned 32-bit count of bits per second.
function btrt(bufferSize: number, max: number, avg: number): Buffer {
  return box("btrt", u32(bufferSize, max, avg));
}

function mp4(
  videoChildren: Buffer[],
  audioChildren: Buffer[],
  audioType = "mp4a",
  audioVersion = 0,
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
              ...videoChildren,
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
              audioType,
              u32(0),
              u16(0, 1),
              // QuickTime sound sample description version/revision, then
              // vendor; version 0 is the plain 28-byte record.
              u16(audioVersion, 0),
              u32(0),
              u16(2, 16, 0, 0),
              u32(48000 << 16),
              // Version 1 adds samples/bytes per packet, bytes per frame
              // and bytes per sample; version 2 adds its 36-byte tail.
              ...(audioVersion === 1
                ? [u32(1024, 4096, 4096, 4)]
                : audioVersion === 2
                  ? [
                      u32(72),
                      Buffer.from("40e7700000000000", "hex"), // 48000.0
                      u32(2, 0x7f000000, 16, 0, 4096, 1024),
                    ]
                  : []),
              ...(audioType === "mp4a" ? [box("esds", MP4A_ESDS)] : []),
              ...audioChildren,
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

describe("MP4 btrt measurement", () => {
  it("measures the btrt boxes ffmpeg writes in both entries", () => {
    // avc1: average unknown (0) under a maximum; mp4a: average = maximum.
    expect(
      inspectGeneratedMediaBytes(mp4([btrt(0, 304672, 0)], [btrt(0, 70248, 70248)])),
    ).toEqual(MEASURED);
    // A nonzero decoding buffer and an average under the maximum (FLAC).
    expect(
      inspectGeneratedMediaBytes(mp4([btrt(12288, 128000, 96288)], [])),
    ).toEqual(MEASURED);
    // No btrt at all still measures.
    expect(inspectGeneratedMediaBytes(mp4([], []))).toEqual(MEASURED);
  });

  it("refuses a btrt that does not tile its three fields", () => {
    refusal(mp4([box("btrt", u32(0, 304672))], []));
    refusal(mp4([], [box("btrt", u32(0, 70248, 70248, 0))]));
    refusal(mp4([box("btrt")], []));
  });

  it("refuses two btrt boxes in one entry", () => {
    refusal(mp4([btrt(0, 304672, 0), btrt(0, 304672, 0)], []));
    refusal(mp4([], [btrt(0, 70248, 70248), btrt(0, 70248, 70248)]));
  });

  it("refuses an average above the one-second maximum", () => {
    refusal(mp4([btrt(0, 100000, 100001)], []));
    refusal(mp4([], [btrt(0, 70248, 128000)]));
  });

  it("reads the btrt in any audio sample entry, not only known codecs", () => {
    // in24/samr entries are accepted inputs, so their btrt is read too.
    expect(
      inspectGeneratedMediaBytes(mp4([], [btrt(0, 70248, 70248)], "in24")),
    ).toEqual(MEASURED);
    refusal(mp4([], [btrt(0, 70248, 128000)], "in24"));
    refusal(mp4([], [btrt(0, 70248, 128000)], "samr"));
  });

  it("finds the child boxes after a QuickTime version 1/2 audio record", () => {
    // The longer record is not a child box: a good btrt, and no btrt at
    // all, both measure; a bad one after the record is still refused.
    expect(
      inspectGeneratedMediaBytes(mp4([], [btrt(0, 70248, 70248)], "mp4a", 1)),
    ).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [], "mp4a", 1))).toEqual(
      MEASURED,
    );
    refusal(mp4([], [btrt(0, 70248, 128000)], "mp4a", 1));
    expect(
      inspectGeneratedMediaBytes(mp4([], [btrt(0, 70248, 70248)], "mp4a", 2)),
    ).toEqual(MEASURED);
    refusal(mp4([], [btrt(0, 70248, 128000)], "mp4a", 2));
  });

  it("refuses an audio record version it cannot locate children in", () => {
    try {
      inspectGeneratedMediaBytes(mp4([], [], "mp4a", 3));
      expect.unreachable("Expected SocialMediaError(415)");
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediaError);
      expect((error as SocialMediaError).status).toBe(415);
    }
  });
});
