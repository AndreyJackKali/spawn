import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the audio sample entry varies. An
// alac entry carries one `alac` box: a reserved word, then the 24-byte
// ALACSpecificConfig (frame length, compatible version, bit depth, the
// pb/mb/kb tuning bytes, channel count, max run, max frame bytes,
// average bit rate, sample rate), with a `btrt` beside it in ffmpeg
// output.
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

// Payloads recorded from ffmpeg 8.1 (`-c:a alac` in MP4): mono 16-bit
// 48 kHz, stereo 24-bit 96 kHz, stereo 16-bit 192 kHz and 5.1 16-bit
// 48 kHz. The entry's legacy sample-rate field stays capped at
// 48000 << 16 past 48 kHz; the config carries the real rate.
const ALAC = {
  mono48k: "00000000000010000010280a0e01000000002004000bb8000000bb80",
  stereo96k: "00000000000010000018280a0e020000000060040046500000017700",
  stereo192k: "00000000000010000010280a0e02000000004004005dc0000002ee00",
  surround48k: "00000000000010000010280a0e0600000000c004004650000000bb80",
};
function config(hex: string): Buffer {
  return box("alac", Buffer.from(hex, "hex"));
}
function mutated(offset: number, ...bytes: number[]): Buffer {
  const payload = Buffer.from(ALAC.stereo96k, "hex");
  payload.set(bytes, offset);
  return box("alac", payload);
}
function btrt(): Buffer {
  return box("btrt", u32(0, 500000, 500000));
}

function mp4(
  audioChildren: Buffer[],
  audioType = "alac",
  audioVersion = 0,
  channels = 2,
  bits = 24,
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
              u16(channels, bits, 0, 0),
              u32(48000 << 16),
              // Version 1 adds samples/bytes per packet, bytes per frame
              // and bytes per sample; version 2 adds its 36-byte tail.
              ...(audioVersion === 1
                ? [u32(1024, 4096, 4096, 4)]
                : audioVersion === 2
                  ? [
                      u32(72),
                      Buffer.from("40e7700000000000", "hex"), // 48000.0
                      u32(channels, 0x7f000000, bits, 0, 4096, 1024),
                    ]
                  : []),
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

describe("MP4 ALAC config measurement", () => {
  it("measures the alac boxes ffmpeg writes, btrt beside them", () => {
    expect(
      inspectGeneratedMediaBytes(mp4([config(ALAC.mono48k), btrt()], "alac", 0, 1, 16)),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([config(ALAC.stereo96k), btrt()])),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([config(ALAC.stereo192k)], "alac", 0, 2, 16)),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([config(ALAC.surround48k)], "alac", 0, 6, 16)),
    ).toEqual(MEASURED);
    // The config is found after a QuickTime version-1/2 audio record too.
    expect(
      inspectGeneratedMediaBytes(mp4([config(ALAC.stereo96k)], "alac", 1)),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([config(ALAC.stereo96k)], "alac", 2)),
    ).toEqual(MEASURED);
  });

  it("refuses an alac entry with no config box, or two", () => {
    refusal(mp4([]));
    refusal(mp4([btrt()]));
    refusal(mp4([config(ALAC.stereo96k), config(ALAC.stereo96k)]));
  });

  it("refuses a config box that is not the fixed 28-byte record", () => {
    // Reserved word is not zero.
    refusal(mp4([mutated(0, 0, 0, 0, 1)]));
    // Truncated ALACSpecificConfig, and trailing bytes after it.
    refusal(mp4([box("alac", Buffer.from(ALAC.stereo96k, "hex").subarray(0, 27))]));
    refusal(mp4([box("alac", Buffer.from(ALAC.stereo96k + "00", "hex"))]));
    refusal(mp4([box("alac", Buffer.alloc(0))]));
  });

  it("refuses an ALACSpecificConfig that does not read", () => {
    // Frames of no samples.
    refusal(mp4([mutated(4, 0, 0, 0, 0)]));
    // Compatible version must be 0.
    refusal(mp4([mutated(8, 1)]));
    // Bit depth outside the codec's 16/20/24/32.
    refusal(mp4([mutated(9, 8)]));
    refusal(mp4([mutated(9, 33)]));
    // No channels, more than the codec's eight, and a channel count the
    // sample entry does not agree with.
    refusal(mp4([mutated(13, 0)]));
    refusal(mp4([mutated(13, 9)], "alac", 0, 9));
    refusal(mp4([config(ALAC.mono48k)]));
    // A bit depth the sample entry does not agree with: ffmpeg writes the
    // config's depth into the entry's sample-size field (24 above, 16 for
    // the mono/surround records), and into the version-2 record's
    // bits-per-channel field.
    refusal(mp4([config(ALAC.stereo96k)], "alac", 0, 2, 16));
    refusal(mp4([config(ALAC.stereo96k)], "alac", 1, 2, 16));
    refusal(mp4([config(ALAC.stereo96k)], "alac", 2, 2, 16));
    // A sample rate of zero.
    refusal(mp4([mutated(24, 0, 0, 0, 0)]));
  });
});
