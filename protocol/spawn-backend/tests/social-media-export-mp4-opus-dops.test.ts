import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the audio sample entry varies. The
// audio track is Opus: ffmpeg muxes it as an `Opus` sample entry carrying
// exactly one `dOps` decoder-configuration box (plus a `btrt`), at a
// 48 kHz media timescale with 20 ms samples.
const TIMESCALE = 1000;
const SAMPLES = 40;
const SAMPLE_TICKS = 50;
const CHUNK_SAMPLES = 4;
const AUDIO_SAMPLES = 100; // 100 Opus packets of 960 ticks at 48 kHz.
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

// An OpusSpecificBox record, big-endian as stored in `dOps`: version,
// output channel count, pre-skip, input sample rate, output gain, channel
// mapping family, and for a nonzero family the stream count, coupled count
// and one mapping byte per output channel. The defaults are the record
// ffmpeg writes for a mono Opus track (pre-skip 312, 48 kHz input).
function dOps(
  channels = 1,
  family = 0,
  mapping: { streams: number; coupled: number; map: number[] } | undefined = undefined,
  fields: { version?: number; preskip?: number; inputRate?: number; gain?: number } = {},
): Buffer {
  return box(
    "dOps",
    Buffer.from([fields.version ?? 0, channels]),
    u16(fields.preskip ?? 312),
    u32(fields.inputRate ?? 48000),
    u16((fields.gain ?? 0) & 0xffff),
    Buffer.from([family]),
    ...(mapping
      ? [Buffer.from([mapping.streams, mapping.coupled, ...mapping.map])]
      : []),
  );
}

interface EntryFields {
  channels?: number;
  bits?: number;
  rate?: number;
}

function mp4(children: Buffer[], fields: EntryFields = {}): Uint8Array {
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
              "Opus",
              u32(0),
              u16(0, 1),
              u32(0, 0),
              u16(fields.channels ?? 1, fields.bits ?? 16, 0, 0),
              u32((fields.rate ?? 48000) << 16),
              ...children,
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

describe("MP4 Opus dOps measurement", () => {
  it("measures the mono dOps ffmpeg writes, with its btrt beside it", () => {
    expect(
      inspectGeneratedMediaBytes(mp4([dOps(), box("btrt", u32(0, 69698, 69698))])),
    ).toEqual(MEASURED);
  });

  it("measures a stereo family 0 record with a gain and a 44.1 kHz input rate", () => {
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(2, 0, undefined, { gain: -256, inputRate: 44100 })], { channels: 2 }),
      ),
    ).toEqual(MEASURED);
  });

  it("measures a 5.1 family 1 record", () => {
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(6, 1, { streams: 4, coupled: 2, map: [0, 1, 2, 3, 4, 5] })], {
          channels: 6,
        }),
      ),
    ).toEqual(MEASURED);
  });

  it("measures an 8-channel family 1 record and a 255-decoded-channel family 255 record", () => {
    // Family 1 is the Vorbis layout, defined for at most 8 output channels.
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(8, 1, { streams: 5, coupled: 3, map: [0, 1, 2, 3, 4, 5, 6, 7] })], {
          channels: 8,
        }),
      ),
    ).toEqual(MEASURED);
    // A mapping byte names a decoded channel, and 255 names silence, so
    // streams plus coupled may reach but not pass 255.
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(2, 255, { streams: 128, coupled: 127, map: [0, 254] })], {
          channels: 255,
        }),
      ),
    ).toEqual(MEASURED);
  });

  it("measures a family 255 record with a silent channel", () => {
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(3, 255, { streams: 2, coupled: 1, map: [0, 255, 2] })], {
          channels: 3,
        }),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an Opus entry with no dOps, or two of them", () => {
    refusal(mp4([]));
    refusal(mp4([box("btrt", u32(0, 69698, 69698))]));
    refusal(mp4([dOps(), dOps()]));
  });

  it("refuses a dOps record that does not tile its box", () => {
    // Cut short of the fixed fields, a trailing byte on a family 0 record,
    // and a family 1 record whose mapping table is short a channel.
    refusal(mp4([box("dOps", Buffer.alloc(10))]));
    refusal(mp4([box("dOps", Buffer.from(dOps().subarray(8)), Buffer.from([0]))]));
    refusal(mp4([dOps(6, 1, { streams: 4, coupled: 2, map: [0, 1, 2, 3, 4] })], { channels: 6 }));
    refusal(mp4([dOps(2, 1)], { channels: 2 }));
  });

  it("refuses a dOps version this reader does not define", () => {
    refusal(mp4([dOps(1, 0, undefined, { version: 1 })]));
  });

  it("refuses a channel count no decoder can open", () => {
    refusal(mp4([dOps(0)], { channels: 0 }));
    // Family 0 is the mono/stereo layout; three channels need a mapping.
    refusal(mp4([dOps(3)], { channels: 3 }));
    // The entry's channel count is the decoded channel count.
    refusal(mp4([dOps(2)], { channels: 1 }));
    refusal(
      mp4([dOps(6, 1, { streams: 4, coupled: 2, map: [0, 1, 2, 3, 4, 5] })], {
        channels: 2,
      }),
    );
  });

  it("measures Ambisonic family 2 records", () => {
    // First order alone, and with one non-diegetic stereo pair.
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(4, 2, { streams: 4, coupled: 0, map: [0, 1, 2, 3] })], { channels: 4 }),
      ),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(
        mp4([dOps(6, 2, { streams: 5, coupled: 1, map: [2, 3, 4, 5, 0, 1] })], { channels: 6 }),
      ),
    ).toEqual(MEASURED);
  });

  it("leaves the matrix-mapped family 3 unmeasured", () => {
    try {
      inspectGeneratedMediaBytes(
        mp4([dOps(4, 3, { streams: 4, coupled: 0, map: [0, 1, 2, 3] })], { channels: 4 }),
      );
      expect.unreachable("Expected SocialMediaError(415)");
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediaError);
      expect((error as SocialMediaError).status).toBe(415);
    }
  });

  it("refuses a reserved family, or a family 2 channel count that is no Ambisonic order", () => {
    refusal(mp4([dOps(2, 2, { streams: 1, coupled: 1, map: [0, 1] })], { channels: 2 }));
    refusal(mp4([dOps(2, 254, { streams: 1, coupled: 1, map: [0, 1] })], { channels: 2 }));
  });

  it("refuses a mapping table naming streams that are not there", () => {
    refusal(mp4([dOps(2, 1, { streams: 0, coupled: 0, map: [0, 1] })], { channels: 2 }));
    refusal(mp4([dOps(2, 1, { streams: 1, coupled: 2, map: [0, 1] })], { channels: 3 }));
    // Two decoded channels are indices 0 and 1; 2 names nothing, and only
    // 255 may name silence.
    refusal(mp4([dOps(2, 1, { streams: 1, coupled: 1, map: [0, 2] })], { channels: 2 }));
  });

  it("refuses a family 1 record past the Vorbis layout's 8 output channels", () => {
    // The mapping table itself is consistent; only the channel count is
    // past what the family 1 layout defines.
    refusal(
      mp4([dOps(9, 1, { streams: 5, coupled: 4, map: [0, 1, 2, 3, 4, 5, 6, 7, 8] })], {
        channels: 9,
      }),
    );
  });

  it("refuses a mapping table whose decoded channels pass 255", () => {
    // 200 streams plus 200 coupled streams decode 400 channels, but a
    // mapping byte can only name 0-254 (255 is silence).
    refusal(
      mp4([dOps(2, 255, { streams: 200, coupled: 200, map: [0, 1] })], {
        channels: 400,
      }),
    );
  });

  it("refuses an Opus entry whose record fields are not the Opus ones", () => {
    refusal(mp4([dOps()], { bits: 24 }));
    refusal(mp4([dOps()], { rate: 44100 }));
  });
});
