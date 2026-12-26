import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the audio sample entry's type and
// child boxes vary. An fLaC entry carries one `dfLa` box: a version/flags
// word, then the FLAC metadata blocks, STREAMINFO first (FLAC in ISO
// BMFF), with a `btrt` beside it in ffmpeg output.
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

// Payloads recorded from ffmpeg 8.1 (`-c:a flac` in MP4): 48 kHz and
// 44.1 kHz mono. Each is the version/flags word, then one last-flagged
// STREAMINFO block (type 0, 34 bytes: block/frame sizes, sample rate,
// channels, bits per sample, total samples, MD5).
const DFLA = {
  rate48k:
    "00000000800000221200120000041f0004f30bb800f0000177006fa85e77f531259b20ed675c2dd92098",
  rate44k:
    "0000000080000022120012000002f20004f00ac440f00000ac44a484b660d9e033b09bed9e686a7473ec",
};
function config(hex: string): Buffer {
  return box("dfLa", Buffer.from(hex, "hex"));
}
function btrt(): Buffer {
  return box("btrt", u32(0, 500000, 500000));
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

describe("MP4 FLAC dfLa measurement", () => {
  it("measures the dfLa boxes ffmpeg writes, btrt beside them", () => {
    for (const hex of Object.values(DFLA))
      expect(
        inspectGeneratedMediaBytes(mp4([], [config(hex), btrt()], "fLaC")),
      ).toEqual(MEASURED);
    // A PADDING block after STREAMINFO, last-flagged instead of it.
    const padded = DFLA.rate48k.replace("80000022", "00000022") + "81000004" + "00000000";
    expect(inspectGeneratedMediaBytes(mp4([], [config(padded)], "fLaC"))).toEqual(
      MEASURED,
    );
    // The config is found after a QuickTime version-1 audio record too.
    expect(
      inspectGeneratedMediaBytes(mp4([], [config(DFLA.rate48k)], "fLaC", 1)),
    ).toEqual(MEASURED);
  });

  it("refuses an fLaC entry with no dfLa, or two", () => {
    refusal(mp4([], [], "fLaC"));
    refusal(mp4([], [btrt()], "fLaC"));
    refusal(mp4([], [config(DFLA.rate48k), config(DFLA.rate48k)], "fLaC"));
  });

  it("refuses a dfLa whose metadata blocks do not tile", () => {
    const good = DFLA.rate48k;
    // Version/flags are not zero.
    refusal(mp4([], [config("01000000" + good.slice(8))], "fLaC"));
    // No metadata block at all, and a block header cut short.
    refusal(mp4([], [config("00000000")], "fLaC"));
    refusal(mp4([], [config(good.slice(0, 14))], "fLaC"));
    // STREAMINFO claims 34 bytes the box does not hold; trailing bytes.
    refusal(mp4([], [config(good.slice(0, -2))], "fLaC"));
    refusal(mp4([], [config(good + "00")], "fLaC"));
    // The last-block flag is clear on the only block, so more must follow.
    refusal(mp4([], [config(good.replace("80000022", "00000022"))], "fLaC"));
    // A block follows the last-flagged STREAMINFO.
    refusal(mp4([], [config(good + "8100000000")], "fLaC"));
    // Block type 127 is invalid, and STREAMINFO is not first / repeats.
    refusal(mp4([], [config(good.replace("80000022", "ff000022"))], "fLaC"));
    refusal(mp4([], [config(good.replace("80000022", "81000022"))], "fLaC"));
    const repeated =
      good.replace("80000022", "00000022") + good.slice(8);
    refusal(mp4([], [config(repeated)], "fLaC"));
    // STREAMINFO is not its fixed 34 bytes.
    refusal(
      mp4([], [config(good.replace("80000022", "80000021").slice(0, -2))], "fLaC"),
    );
  });

  it("refuses a STREAMINFO that does not read", () => {
    const good = DFLA.rate48k;
    const swap = (from: string, to: string) => {
      expect(good).toContain(from);
      return good.replace(from, to);
    };
    // Minimum block size below the format's 16, and max below min.
    refusal(mp4([], [config(swap("12001200", "000f1200"))], "fLaC"));
    refusal(mp4([], [config(swap("12001200", "120011ff"))], "fLaC"));
    // Maximum frame size below the minimum, both known.
    refusal(mp4([], [config(swap("00041f0004f3", "0004f300041f"))], "fLaC"));
    // Sample rate 0 is invalid; past 655350 Hz no frame header can say it.
    refusal(mp4([], [config(swap("0bb800f0", "000000f0"))], "fLaC"));
    refusal(mp4([], [config(swap("0bb800f0", "fffff0f0"))], "fLaC"));
    // Bits per sample below the format's 4 (field is bps - 1).
    refusal(mp4([], [config(swap("0bb800f0", "0bb80020"))], "fLaC"));
  });
});
