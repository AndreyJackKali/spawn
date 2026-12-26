import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample tables vary: each track
// may carry `saio` boxes naming where its sample auxiliary information
// sits in the file.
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

function mp4(videoTables: Buffer[] = [], audioTables: Buffer[] = []): Uint8Array {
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
          box("stts", u32(0, 1, AUDIO_SAMPLES, 960)),
          ...audioTables,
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
// The first byte of mdat data, where sample auxiliary information stored
// in the media data would sit.
const MDAT_DATA = 36;

// ISO/IEC 14496-12 SampleAuxiliaryInformationOffsetsBox: version 0 or 1,
// flags bit 0 saying aux_info_type and aux_info_type_parameter follow,
// then entry_count and that many absolute offsets (u32 in version 0,
// u64 in version 1).
function saio(
  offsets: (number | bigint)[],
  options: {
    version?: number;
    flags?: number;
    auxType?: string;
    auxParameter?: number;
    entryCount?: number;
  } = {},
): Buffer {
  const version = options.version ?? 0;
  const flags = options.flags ?? (options.auxType === undefined ? 0 : 1);
  const parts = [u32((version << 24) | flags)];
  if (flags & 1) parts.push(text(options.auxType ?? "cenc"), u32(options.auxParameter ?? 0));
  parts.push(u32(options.entryCount ?? offsets.length));
  parts.push(version === 1 ? u64(...offsets) : u32(...(offsets as number[])));
  return box("saio", ...parts);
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

describe("MP4 sample auxiliary information offsets (saio) measurement", () => {
  it("measures tracks whose saio offsets read", () => {
    // One entry: the auxiliary information for every chunk is contiguous.
    expect(inspectGeneratedMediaBytes(mp4([saio([MDAT_DATA])]))).toEqual(MEASURED);
    // One entry per chunk, version 1 wide offsets, named aux stream.
    expect(
      inspectGeneratedMediaBytes(
        mp4([
          saio(
            Array.from({ length: VIDEO_CHUNKS }, (_, i) => MDAT_DATA + i * 100),
            { version: 1, auxType: "cenc" },
          ),
        ]),
      ),
    ).toEqual(MEASURED);
    // Several streams may coexist when their type or parameter differs,
    // and a flagless box (implied type) beside a named one is another.
    expect(
      inspectGeneratedMediaBytes(
        mp4([
          saio([MDAT_DATA]),
          saio([MDAT_DATA + 8], { auxType: "cenc", auxParameter: 0 }),
          saio([MDAT_DATA + 16], { auxType: "cenc", auxParameter: 1 }),
        ]),
      ),
    ).toEqual(MEASURED);
    // The implied stream beside the same type at another parameter is
    // a distinct stream.
    expect(
      inspectGeneratedMediaBytes(
        mp4([
          saio([MDAT_DATA]),
          saio([MDAT_DATA + 8], { auxType: "avc1", auxParameter: 1 }),
        ]),
      ),
    ).toEqual(MEASURED);
    // The audio track has one chunk, so one entry names it.
    expect(inspectGeneratedMediaBytes(mp4([], [saio([MDAT_DATA])]))).toEqual(MEASURED);
    expect(
      inspectGeneratedMediaBytes(mp4([saio([MDAT_DATA])], [saio([MDAT_DATA])])),
    ).toEqual(MEASURED);
  });

  it("refuses a saio whose entry_count is neither one nor the chunk count", () => {
    refusal(mp4([saio([])]));
    refusal(mp4([saio([MDAT_DATA, MDAT_DATA])]));
    refusal(mp4([saio(Array(VIDEO_CHUNKS + 1).fill(MDAT_DATA))]));
    // Per-sample offsets are not this box's shape either.
    refusal(mp4([saio(Array(SAMPLES).fill(MDAT_DATA))]));
    // A video-sized table on the one-chunk audio track names chunks
    // the track does not have.
    refusal(mp4([], [saio(Array(VIDEO_CHUNKS).fill(MDAT_DATA))]));
  });

  it("refuses a duplicated saio stream", () => {
    // Two flagless boxes claim the same implied stream.
    refusal(mp4([saio([MDAT_DATA]), saio([MDAT_DATA + 8])]));
    // So do two naming the same aux type and parameter.
    refusal(
      mp4([
        saio([MDAT_DATA], { auxType: "cenc", auxParameter: 1 }),
        saio([MDAT_DATA + 8], { auxType: "cenc", auxParameter: 1 }),
      ]),
    );
    // A flagless box names the implied stream: the sample entry type
    // with parameter 0, so spelling that out is the same stream again,
    // on the avc1 video track and the mp4a audio track alike.
    refusal(
      mp4([
        saio([MDAT_DATA]),
        saio([MDAT_DATA + 8], { auxType: "avc1", auxParameter: 0 }),
      ]),
    );
    refusal(
      mp4(
        [],
        [
          saio([MDAT_DATA]),
          saio([MDAT_DATA + 8], {
            version: 1,
            auxType: "mp4a",
            auxParameter: 0,
          }),
        ],
      ),
    );
  });

  it("refuses a saio that does not tile or carries reserved bits", () => {
    // Version runs 0 or 1; only flags bit 0 is defined.
    refusal(mp4([saio([MDAT_DATA], { version: 2 })]));
    refusal(mp4([saio([MDAT_DATA], { flags: 2 })]));
    refusal(mp4([saio([MDAT_DATA], { flags: 3, auxType: "cenc" })]));
    // entry_count must agree with the offsets that follow it.
    refusal(mp4([saio(Array(VIDEO_CHUNKS - 1).fill(MDAT_DATA), { entryCount: VIDEO_CHUNKS })]));
    refusal(mp4([saio([MDAT_DATA, MDAT_DATA], { entryCount: 1 })]));
    // A trailing byte past the offsets is not part of the table.
    refusal(mp4([box("saio", u32(0, 1, MDAT_DATA), Buffer.from([0]))]));
    // Flags bit 0 promises the aux type and parameter words.
    refusal(mp4([box("saio", u32(1), text("cenc"))]));
    // Too short to hold the version/flags and entry_count words.
    refusal(mp4([box("saio", u32(0))]));
    refusal(mp4([box("saio")]));
  });

  it("refuses a saio offset outside the file", () => {
    // Offsets in the sample table are absolute positions in the file;
    // one past its end names auxiliary information that is not there.
    refusal(mp4([saio([1_000_000])]));
    refusal(mp4([saio([0xffffffff])]));
    refusal(mp4([saio([1_000_000], { version: 1 })]));
    refusal(mp4([saio([1n << 60n], { version: 1 })]));
    // An offset exactly at end of file names zero bytes of auxiliary
    // information, the same absence as one past it; the last byte of
    // the file is still a position inside it.
    const eof = mp4([saio([0])]).length;
    refusal(mp4([saio([eof])]));
    refusal(mp4([saio([mp4([saio([0], { version: 1 })]).length], { version: 1 })]));
    expect(inspectGeneratedMediaBytes(mp4([saio([eof - 1])]))).toEqual(MEASURED);
  });
});
