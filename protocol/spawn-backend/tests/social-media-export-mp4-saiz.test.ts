import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// The smallest progressive MP4 the inspector measures, as in the main
// social-media-export suite: one enabled video track and one audio track
// whose samples sit in one mdat. Only the sample tables vary: each track
// may carry a `saiz` box sizing its sample auxiliary information.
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

// ISO/IEC 14496-12 SampleAuxiliaryInformationSizesBox (version 0): when
// flags bit 0 is set, an aux_info_type and aux_info_type_parameter pair
// names the auxiliary information; then a one-byte
// default_sample_info_size, a 32-bit sample_count, and, only when the
// default size is 0, one size byte per sample. The count is the number
// of samples in the track, and one box sizes one kind of auxiliary
// information, so two boxes naming the same kind do not read.
function saiz(
  defaultSize: number,
  count: number,
  sizes: number[] = [],
  aux?: [string, number],
  version = 0,
  flags = aux ? 1 : 0,
): Buffer {
  return box(
    "saiz",
    u32((version << 24) | flags),
    ...(aux ? [text(aux[0]), u32(aux[1])] : []),
    Buffer.from([defaultSize]),
    u32(count),
    Buffer.from(sizes),
  );
}
const VIDEO_SAIZ = () => saiz(8, SAMPLES);
const AUDIO_SAIZ = () => saiz(0, AUDIO_SAMPLES, Array(AUDIO_SAMPLES).fill(8));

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

describe("MP4 sample auxiliary information sizes (saiz) measurement", () => {
  it("measures tracks whose saiz sizes their samples", () => {
    expect(inspectGeneratedMediaBytes(mp4([VIDEO_SAIZ()]))).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([], [AUDIO_SAIZ()]))).toEqual(MEASURED);
    // Per-sample sizes on the video track, and a named aux type.
    expect(
      inspectGeneratedMediaBytes(mp4([saiz(0, SAMPLES, Array(SAMPLES).fill(16))])),
    ).toEqual(MEASURED);
    expect(inspectGeneratedMediaBytes(mp4([saiz(8, SAMPLES, [], ["cenc", 0])]))).toEqual(
      MEASURED,
    );
    // Two boxes sizing different kinds of auxiliary information.
    expect(
      inspectGeneratedMediaBytes(
        mp4([saiz(8, SAMPLES, [], ["cenc", 0]), saiz(4, SAMPLES, [], ["cenc", 1])]),
      ),
    ).toEqual(MEASURED);
  });

  it("refuses a saiz that does not size this track's samples", () => {
    // The count is the track's sample count, on either track.
    refusal(mp4([saiz(8, SAMPLES - 1)]));
    refusal(mp4([saiz(8, SAMPLES + 1)]));
    refusal(mp4([], [saiz(8, SAMPLES)]));
    refusal(mp4([saiz(0, SAMPLES - 1, Array(SAMPLES - 1).fill(8))]));
    // Two boxes naming the same auxiliary information, named or not.
    refusal(mp4([VIDEO_SAIZ(), VIDEO_SAIZ()]));
    refusal(mp4([saiz(8, SAMPLES, [], ["cenc", 0]), saiz(4, SAMPLES, [], ["cenc", 0])]));
  });

  it("refuses a saiz that does not tile its box", () => {
    // Unknown version and flags bits other than the aux-type bit.
    refusal(mp4([saiz(8, SAMPLES, [], undefined, 1)]));
    refusal(mp4([saiz(8, SAMPLES, [], undefined, 0, 2)]));
    // The aux-type bit set without the pair it promises.
    refusal(mp4([box("saiz", u32(1), Buffer.from([8]), u32(SAMPLES))]));
    // Per-sample sizes short of, or past, the sample count.
    refusal(mp4([saiz(0, SAMPLES, Array(SAMPLES - 1).fill(8))]));
    refusal(mp4([saiz(0, SAMPLES, Array(SAMPLES + 1).fill(8))]));
    // A default size leaves no room for per-sample sizes or trailing bytes.
    refusal(mp4([saiz(8, SAMPLES, [8])]));
    refusal(mp4([box("saiz", u32(0), Buffer.from([8]), u32(SAMPLES), Buffer.from([0]))]));
    // Too short to hold the default size and count.
    refusal(mp4([box("saiz", u32(0))]));
    refusal(mp4([box("saiz", u32(0), Buffer.from([8]))]));
  });
});
