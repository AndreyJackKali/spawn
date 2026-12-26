import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample tables vary: each track
// may carry a `padb` box: a sample count, then one reserved bit and a
// 3-bit padding count per sample, two samples to a byte.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const AUDIO_SAMPLES = 100;
// An odd count over the same 96,000 audio ticks (125 * 768), so the
// measured duration is unchanged while padb's last byte is half unused.
const ODD_AUDIO_SAMPLES = 125;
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

function mp4(
  videoTables: Buffer[] = [],
  audioTables: Buffer[] = [],
  audioSamples = AUDIO_SAMPLES,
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
  end += audioSamples * 40;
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
          ...videoTables,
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
          box("stts", u32(0, 1, audioSamples, 96000 / audioSamples)),
          ...audioTables,
          box("stsz", u32(0, 0, audioSamples), u32(...Array(audioSamples).fill(40))),
          box("stsc", u32(0, 1, 1, audioSamples, 1)),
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


// ISO/IEC 14496-12 PaddingBitsBox: version/flags 0, sample_count, then
// for each sample a reserved bit (0) and a 3-bit pad, packed two to a
// byte. An odd count leaves the last byte's low nibble unused.
function padb(pads: number[], header = 0, count = pads.length): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < pads.length; i += 2)
    bytes.push((pads[i] << 4) | (pads[i + 1] ?? 0));
  return box("padb", u32(header, count), Buffer.from(bytes));
}
function videoPadb(): Buffer {
  const pads = Array(SAMPLES).fill(0);
  pads[0] = 7;
  pads[1] = 1;
  return padb(pads);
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

describe("MP4 padding bits (padb) measurement", () => {
  it("measures tracks whose padb names every sample", () => {
    expect(inspectGeneratedMediaBytes(mp4([videoPadb()]))).toEqual(MEASURED);
    // Every pad value 0-7 reads fine.
    expect(
      inspectGeneratedMediaBytes(
        mp4([padb(Array.from({ length: SAMPLES }, (_, i) => i % 8))]),
      ),
    ).toEqual(MEASURED);
    // The audio track's table counts its own samples, not the video's.
    expect(
      inspectGeneratedMediaBytes(mp4([], [padb(Array(AUDIO_SAMPLES).fill(0))])),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(
        mp4([videoPadb()], [padb(Array(AUDIO_SAMPLES).fill(3))]),
      ),
    ).toEqual(MEASURED);
    // An odd sample count leaves the final byte's low nibble unused;
    // zero there (as `padb` packs it) measures like any other table.
    expect(
      inspectGeneratedMediaBytes(
        mp4([], [padb(Array(ODD_AUDIO_SAMPLES).fill(3))], ODD_AUDIO_SAMPLES),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses a padb that does not name exactly the track's samples", () => {
    refusal(mp4([videoPadb(), videoPadb()]));
    refusal(mp4([padb(Array(SAMPLES - 1).fill(0))]));
    refusal(mp4([padb(Array(SAMPLES + 1).fill(0))]));
    refusal(mp4([padb([])]));
    // The count must agree with the packed bytes that follow it.
    refusal(mp4([padb(Array(SAMPLES).fill(0), 0, SAMPLES - 2)]));
    refusal(mp4([padb(Array(SAMPLES).fill(0), 0, SAMPLES + 2)]));
    // A trailing byte past the packed samples is not part of the table.
    refusal(mp4([box("padb", u32(0, SAMPLES), Buffer.alloc(SAMPLES / 2 + 1))]));
    // A video-sized table on the audio track names the wrong samples.
    refusal(mp4([], [padb(Array(SAMPLES).fill(0))]));
  });

  it("refuses a padb whose reserved bits are set", () => {
    // Version and flags are both zero.
    refusal(mp4([padb(Array(SAMPLES).fill(0), 0x01000000)]));
    refusal(mp4([padb(Array(SAMPLES).fill(0), 1)]));
    // Each sample's leading bit is reserved and must be zero, in either
    // nibble of a packed byte.
    const high = Buffer.alloc(SAMPLES / 2);
    high[0] = 0x80;
    refusal(mp4([box("padb", u32(0, SAMPLES), high)]));
    const low = Buffer.alloc(SAMPLES / 2);
    low[SAMPLES / 2 - 1] = 0x08;
    refusal(mp4([box("padb", u32(0, SAMPLES), low)]));
    // Too short to hold the version/flags and count words.
    refusal(mp4([box("padb", u32(0))]));
  });

  it("refuses a padb whose unused final nibble is set", () => {
    // With an odd sample count the last byte's low nibble names no
    // sample. It must be zero whole: neither its reserved bit (0x08)
    // nor its pad bits (0x07) may carry bits nothing reads.
    for (const unused of [0x08, 0x07, 0x0f]) {
      const packed = Buffer.alloc(Math.ceil(ODD_AUDIO_SAMPLES / 2));
      packed[packed.length - 1] = unused;
      refusal(
        mp4(
          [],
          [box("padb", u32(0, ODD_AUDIO_SAMPLES), packed)],
          ODD_AUDIO_SAMPLES,
        ),
      );
    }
  });
});
