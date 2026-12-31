import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. The audio edit starts at media time 0, so
// it is not an AAC priming trim and nothing else reads the sample entry's
// configuration. Only that entry varies.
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
// An AAC-LC, 44.1 kHz stereo `esds` in one-byte descriptor sizes, as in the
// main suite and as Android's muxer writes it, SLConfigDescriptor nested
// inside the DecoderConfigDescriptor: byte 11 is the objectTypeIndication,
// byte 12 the stream type, bytes 26-27 the AudioSpecificConfig.
const ESDS_AAC = Buffer.from(
  "000000000319000000041440150000000001f4000001f40005021210060102",
  "hex",
);
// The `esds` ffmpeg writes for the same stream, four-group descriptor sizes
// and the SLConfigDescriptor beside the DecoderConfigDescriptor.
const ESDS_AAC_FFMPEG = Buffer.from(
  "000000000380808025000100048080801740150000000001f400000008c30580808005121056e500068080800102",
  "hex",
);
// The whole `esds` payload ffmpeg writes for MP3 audio in MP4 (measured on
// `ffmpeg -c:a libmp3lame` output): object type 0x6b, audio stream type, no
// DecoderSpecificInfo, then an SLConfigDescriptor.
const ESDS_MP3 = Buffer.from(
  "00000000038080801b000100048080800d6b150000000000fed50000fed5068080800102",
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

function audioRecord(channels = 2, bits = 16, rate = 44100): Buffer {
  return Buffer.concat([u32(0), u16(0, 1), u32(0, 0), u16(channels, bits, 0, 0), u32(rate * 65536)]);
}
function mp4(entryType: string, description?: Buffer, record = audioRecord()): Uint8Array {
  const duration = SAMPLES * SAMPLE_TICKS;
  const sizes = Array.from({ length: SAMPLES }, (_, i) => 60 + (i % 7) * 10);
  const chunks: number[] = [];
  let end = 8 + 20 + 8; // ftyp box, then the mdat header; samples start here.
  for (let i = 0; i < SAMPLES; i += CHUNK_SAMPLES) {
    chunks.push(end);
    for (let j = i; j < i + CHUNK_SAMPLES; j++) end += sizes[j];
  }
  const audioChunk = end;
  const audioSamples = 87; // 86 AAC frames of 1024 ticks plus a 136-tick tail.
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
          box("stsz", u32(0, 0, SAMPLES), u32(...sizes)),
          box("stsc", u32(0, 1, 1, CHUNK_SAMPLES, 1)),
          box("stco", u32(0, chunks.length), u32(...chunks)),
        ),
      ),
    ),
  );
  const audioEntry = Buffer.concat([
    record,
    ...(description ? [description] : []),
  ]);
  const audioTrak = box(
    "trak",
    box("tkhd", trackHeader(2, false)),
    box("edts", box("elst", u32(0, 1, duration, 0, 0x10000))),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, 44100, 88200), u16(0x55c4, 0)),
      header("hdlr", "soun"),
      box(
        "minf",
        box("smhd", u32(0), u16(0, 0)),
        dinf,
        box(
          "stbl",
          box("stsd", u32(0, 1), box(entryType, audioEntry)),
          box("stts", u32(0, 2, 86, 1024, 1, 136)),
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

function mutated(at: number, value: number): Buffer {
  const copy = Buffer.from(ESDS_AAC);
  copy[at] = value;
  return box("esds", copy);
}

// Rebuilds the AAC-LC `esds` above with a different ES_Descriptor flags
// byte (and the fields those flags insert before the DecoderConfigDescriptor)
// and/or a different AudioSpecificConfig, keeping every descriptor length
// honest. The 13 fixed DecoderConfigDescriptor bytes are copied from the
// recorded fixture; the SLConfigDescriptor stays nested as Android writes it.
function rebuiltEsds(flags: number, inserted: number[], asc: number[]): Buffer {
  const decoder = Buffer.concat([
    Buffer.from([0x04, 13 + 2 + asc.length + 3]),
    ESDS_AAC.subarray(11, 24),
    Buffer.from([0x05, asc.length, ...asc, 0x06, 0x01, 0x02]),
  ]);
  const stream = Buffer.concat([
    Buffer.from([0x03, 3 + inserted.length + decoder.length, 0, 0, flags, ...inserted]),
    decoder,
  ]);
  return box("esds", Buffer.concat([u32(0), stream]));
}

// Packs an AudioSpecificConfig (ISO 14496-3): a 5-bit audio object type,
// the 6-bit extension when that type is the 31 escape, a 4-bit sampling
// index (15 spells the rate out in the next 24 bits), then the 4-bit
// channel configuration.
function asc(objectType: number, extension: number, rateIndex: number): number[] {
  const bits: number[] = [];
  const push = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  push(objectType, 5);
  if (objectType === 31) push(extension, 6);
  push(rateIndex, 4);
  if (rateIndex === 15) push(44100, 24);
  push(2, 4);
  while (bits.length % 8) bits.push(0);
  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8)
    bytes.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
  return bytes;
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

describe("MP4 mp4a esds measurement", () => {
  it("measures an mp4a entry whose esds describes AAC-LC", () => {
    expect(inspectGeneratedMediaBytes(mp4("mp4a", box("esds", ESDS_AAC)))).toEqual(MEASURED);
  });

  it("measures an mp4a entry whose esds ffmpeg wrote for AAC-LC", () => {
    expect(
      inspectGeneratedMediaBytes(mp4("mp4a", box("esds", ESDS_AAC_FFMPEG))),
    ).toEqual(MEASURED);
  });

  it("measures an mp4a entry whose esds describes MP3", () => {
    expect(inspectGeneratedMediaBytes(mp4("mp4a", box("esds", ESDS_MP3)))).toEqual(MEASURED);
  });

  it("measures an mp4a entry carrying other boxes beside its esds", () => {
    const description = Buffer.concat([
      box("btrt", u32(0, 128000, 128000)),
      box("esds", ESDS_AAC),
    ]);
    expect(inspectGeneratedMediaBytes(mp4("mp4a", description))).toEqual(MEASURED);
  });

  it("still measures a non-mp4a audio entry by its own configuration", () => {
    expect(
      inspectGeneratedMediaBytes(
        mp4("alac", box("alac", Buffer.from("00000000000010000010280a0e02000000004004001588800000ac44", "hex"))),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses an mp4a entry with no esds at all", () => {
    refusal(mp4("mp4a"));
  });

  it("refuses an mp4a entry with two esds boxes", () => {
    refusal(
      mp4("mp4a", Buffer.concat([box("esds", ESDS_AAC), box("esds", ESDS_AAC)])),
    );
  });

  it("refuses an esds that is only a full-box header", () => {
    refusal(mp4("mp4a", box("esds", u32(0))));
  });

  it("refuses an esds with a nonzero version or flags", () => {
    refusal(mp4("mp4a", mutated(0, 1)));
    refusal(mp4("mp4a", mutated(3, 1)));
  });

  it("refuses an esds whose ES_Descriptor does not tile the box", () => {
    refusal(mp4("mp4a", box("esds", Buffer.concat([ESDS_AAC, Buffer.from([0])]))));
    refusal(mp4("mp4a", box("esds", ESDS_AAC.subarray(0, ESDS_AAC.length - 1))));
  });

  it("refuses an esds whose stream is reached by URL", () => {
    refusal(mp4("mp4a", mutated(8, 0x40)));
  });

  it("refuses an esds describing a visual stream", () => {
    refusal(mp4("mp4a", mutated(11, 0x20)));
    refusal(mp4("mp4a", mutated(12, (4 << 2) | 1)));
  });

  it("refuses an MPEG-4 Audio esds with no AudioSpecificConfig", () => {
    // Drop the DecoderSpecificInfo and shrink both enclosing descriptors.
    const copy = Buffer.from(ESDS_AAC);
    copy[5] -= 4;
    copy[10] -= 4;
    refusal(
      mp4(
        "mp4a",
        box("esds", Buffer.concat([copy.subarray(0, 24), copy.subarray(28)])),
      ),
    );
  });

  it("refuses an AudioSpecificConfig with a reserved sampling index", () => {
    // Audio object type 2 with sampling index 13, then channel config 2.
    const copy = Buffer.from(ESDS_AAC);
    copy[26] = (2 << 3) | (13 >> 1);
    copy[27] = ((13 & 1) << 7) | (2 << 3);
    refusal(mp4("mp4a", box("esds", copy)));
  });

  it("measures an esds whose ES_Descriptor flags shift the decoder descriptor", () => {
    // streamDependenceFlag inserts a 2-byte dependsOn_ES_ID and
    // OCRstreamFlag a 2-byte OCR_ES_Id before the DecoderConfigDescriptor
    // (ISO 14496-1); both placements, and both together, read the same.
    const aac = asc(2, 0, 4);
    expect(
      inspectGeneratedMediaBytes(mp4("mp4a", rebuiltEsds(0x80, [0, 7], aac))),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4("mp4a", rebuiltEsds(0x20, [0, 9], aac))),
    ).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4("mp4a", rebuiltEsds(0xa0, [0, 7, 0, 9], aac))),
    ).toEqual(MEASURED);
    // The same flags without the fields they promise shift the decoder
    // descriptor into bytes that do not read.
    refusal(mp4("mp4a", rebuiltEsds(0x80, [], aac)));
    refusal(mp4("mp4a", rebuiltEsds(0x20, [], aac)));
  });

  it("reads the sampling index after an AOT-31 escape, not inside it", () => {
    // Extension 52 puts the reserved index 13 where a plain config keeps
    // its sampling index; the real index after the escape is 4 (44.1 kHz).
    expect(
      inspectGeneratedMediaBytes(mp4("mp4a", rebuiltEsds(0, [], asc(31, 52, 4)))),
    ).toEqual(MEASURED);
    // A reserved index after the escape is refused even though the bits a
    // plain config reads there are a harmless extension prefix.
    refusal(mp4("mp4a", rebuiltEsds(0, [], asc(31, 0, 13))));
    refusal(mp4("mp4a", rebuiltEsds(0, [], asc(31, 0, 14))));
    // The escape needs its extension, index and channel configuration:
    // two bytes end inside the extension's aftermath.
    refusal(mp4("mp4a", rebuiltEsds(0, [], asc(31, 0, 4).slice(0, 2))));
  });

  it("measures an explicit sampling rate after an AOT-31 escape only in full", () => {
    const explicit = asc(31, 0, 15);
    expect(explicit).toHaveLength(6);
    expect(
      inspectGeneratedMediaBytes(mp4("mp4a", rebuiltEsds(0, [], explicit))),
    ).toEqual(MEASURED);
    refusal(mp4("mp4a", rebuiltEsds(0, [], explicit.slice(0, 5))));
  });

  it("refuses trailing bytes after the decoder and sync descriptors", () => {
    const copy = Buffer.from(ESDS_AAC);
    copy[5] += 2;
    refusal(
      mp4("mp4a", box("esds", Buffer.concat([copy, Buffer.from([0x06, 0])]))),
    );
  });
});

describe("MP4 version-zero audio sample-entry measurement", () => {
  const description = box("esds", ESDS_AAC);
  function edit(at: number, write: (header: Buffer, at: number) => void): Uint8Array {
    const header = audioRecord();
    write(header, at);
    return mp4("mp4a", description, header);
  }

  it("measures nonzero whole sample rates and valid channel/sample-size shapes without comparing the entry rate to mdhd", () => {
    for (const [channels, bits, rate] of [[1, 16, 44100], [2, 16, 48000], [6, 24, 48000]]) {
      expect(inspectGeneratedMediaBytes(mp4("mp4a", description, audioRecord(channels, bits, rate)))).toEqual(MEASURED);
    }
  });

  it("rejects a truncated base audio record before reading its fields", () => {
    // Non-AAC entry: no codec-specific configuration failure hides the record length check.
    for (const length of [8, 15, 27]) refusal(mp4("sowt", undefined, audioRecord().subarray(0, length)));
  });

  it("refuses nonzero reserved bytes in the common SampleEntry header", () => {
    for (let at = 0; at < 6; at++) refusal(edit(at, (header, offset) => { header[offset] = 1; }));
  });

  it("refuses either reserved word on the version-zero AudioSampleEntry", () => {
    refusal(edit(10, (header, at) => { header.writeUInt16BE(1, at); }));
    refusal(edit(12, (header, at) => { header.writeUInt32BE(1, at); }));
  });

  it("refuses zero channel count and zero sample size", () => {
    refusal(edit(16, (header, at) => { header.writeUInt16BE(0, at); }));
    refusal(edit(18, (header, at) => { header.writeUInt16BE(0, at); }));
  });

  it("refuses nonzero predefined and reserved halfwords", () => {
    refusal(edit(20, (header, at) => { header.writeUInt16BE(1, at); }));
    refusal(edit(22, (header, at) => { header.writeUInt16BE(1, at); }));
  });

  it("refuses zero and fractional 16.16 sample rates", () => {
    for (const value of [0, 1, 44100 * 65536 + 1]) {
      refusal(edit(24, (header, at) => { header.writeUInt32BE(value, at); }));
    }
  });
});
