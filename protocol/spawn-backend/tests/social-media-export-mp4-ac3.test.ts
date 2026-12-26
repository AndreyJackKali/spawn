import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the audio sample entry's type and
// child boxes vary. An ac-3 entry carries one `dac3` AC3SpecificBox and
// an ec-3 entry one `dec3` EC3SpecificBox (ETSI TS 102 366 Annex F),
// with a `btrt` beside it in ffmpeg output.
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

// Payloads recorded from ffmpeg 8.1 (`-c:a ac3`/`eac3` in MP4): mono,
// stereo and 5.1. dac3 is fscod/bsid/bsmod/acmod/lfeon/bit_rate_code/
// reserved; dec3 is data_rate/num_ind_sub, then one record per
// independent substream.
const DAC3 = {
  mono: "100940",
  stereo: "101140",
  surround: "103de0",
};
const DEC3 = {
  mono: "0600200200",
  stereo: "0600200400",
  surround: "0e00200f00",
};
function config(type: string, hex: string): Buffer {
  return box(type, Buffer.from(hex, "hex"));
}
function btrt(): Buffer {
  return box("btrt", u32(0, 192000, 192000));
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

describe("MP4 AC-3/E-AC-3 config measurement", () => {
  it("measures the dac3/dec3 boxes ffmpeg writes, btrt beside them", () => {
    for (const hex of Object.values(DAC3))
      expect(
        inspectGeneratedMediaBytes(mp4([], [config("dac3", hex), btrt()], "ac-3")),
      ).toEqual(MEASURED);
    for (const hex of Object.values(DEC3))
      expect(
        inspectGeneratedMediaBytes(mp4([], [config("dec3", hex), btrt()], "ec-3")),
      ).toEqual(MEASURED);
    // Two independent substreams tile the dec3; a dependent substream
    // adds its chan_loc byte.
    expect(
      inspectGeneratedMediaBytes(
        mp4([], [config("dec3", "0601200400200400")], "ec-3"),
      ),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(
        mp4([], [config("dec3", "060020040201")], "ec-3"),
      ),
    ).toEqual(MEASURED);
    // Dolby Atmos adds the type-A extension flag and a complexity index.
    expect(
      inspectGeneratedMediaBytes(mp4([], [config("dec3", "06002004000110")], "ec-3")),
    ).toEqual(MEASURED);
    // The config is found after a QuickTime version-1 audio record too.
    expect(
      inspectGeneratedMediaBytes(
        mp4([], [config("dac3", DAC3.stereo)], "ac-3", 1),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an ac-3/ec-3 entry with no config, or two", () => {
    refusal(mp4([], [], "ac-3"));
    refusal(mp4([], [btrt()], "ac-3"));
    refusal(
      mp4([], [config("dac3", DAC3.stereo), config("dac3", DAC3.stereo)], "ac-3"),
    );
    refusal(mp4([], [], "ec-3"));
    refusal(
      mp4([], [config("dec3", DEC3.stereo), config("dec3", DEC3.stereo)], "ec-3"),
    );
    // The other codec's config is not this entry's config.
    refusal(mp4([], [config("dec3", DEC3.stereo)], "ac-3"));
    refusal(mp4([], [config("dac3", DAC3.stereo)], "ec-3"));
  });

  it("refuses a dac3 that does not read", () => {
    // Not the three bytes of fields.
    refusal(mp4([], [config("dac3", "1011")], "ac-3"));
    refusal(mp4([], [config("dac3", "10114000")], "ac-3"));
    refusal(mp4([], [config("dac3", "")], "ac-3"));
    // fscod 3 is the reserved sample-rate code.
    refusal(mp4([], [config("dac3", "d01140")], "ac-3"));
    // bit_rate_code 19 and 31 are past the table's last rate (18 = 640k).
    refusal(mp4([], [config("dac3", "101260")], "ac-3"));
    refusal(mp4([], [config("dac3", "1013e0")], "ac-3"));
    // The five reserved bits are set.
    refusal(mp4([], [config("dac3", "101141")], "ac-3"));
  });

  it("refuses a dec3 that does not tile its substreams", () => {
    // Cut short, and trailing bytes after the one substream.
    refusal(mp4([], [config("dec3", "06002004")], "ec-3"));
    refusal(mp4([], [config("dec3", "060020040000")], "ec-3"));
    refusal(mp4([], [config("dec3", "")], "ec-3"));
    // Two bytes that are not the Dolby Atmos extension: no flag, a
    // reserved bit, and a complexity index outside 1 to 16.
    refusal(mp4([], [config("dec3", "06002004000010")], "ec-3"));
    refusal(mp4([], [config("dec3", "06002004000310")], "ec-3"));
    refusal(mp4([], [config("dec3", "06002004000100")], "ec-3"));
    refusal(mp4([], [config("dec3", "06002004000111")], "ec-3"));
    // num_ind_sub claims a second independent substream that is absent.
    refusal(mp4([], [config("dec3", "0601200400")], "ec-3"));
    // num_dep_sub claims a dependent substream but chan_loc is absent.
    refusal(mp4([], [config("dec3", "0600200402")], "ec-3"));
    // fscod 3 is the reserved sample-rate code.
    refusal(mp4([], [config("dec3", "0600e00400")], "ec-3"));
    // Each reserved field is set: after bsid, after lfeon, and the
    // trailing reserved bit where no dependent substream follows.
    refusal(mp4([], [config("dec3", "0600210400")], "ec-3"));
    refusal(mp4([], [config("dec3", "0600200420")], "ec-3"));
    refusal(mp4([], [config("dec3", "0600200401")], "ec-3"));
  });
});
