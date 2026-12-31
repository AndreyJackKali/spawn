/** Immutable, bounded social-media snapshots. The bucket must remain private;
 * only serve() exposes a leased fetch URL. No provider URL or caller-supplied
 * storage key is accepted. This inspects container metadata, not codec decodability
 * or a platform's codec requirements, and never transforms media. */
import type { SocialExportReceipt } from "./export-cleanup";

export interface SocialScope {
  owner_id: string;
  project_id: string;
}

export interface ArtifactRef {
  artifact_id: string;
  content_sha256: string;
  room_id?: string;
  room_artifact_id?: string;
  room_revision?: number;
  room_content_hash?: string;
}

/** A trusted source adapter must resolve the authenticated scope, owned artifact,
 * and pinned room revision before returning bytes. It must bound its own read;
 * the exporter cannot undo an oversized allocation made by a source adapter. */
export interface OwnedMediaPort {
  read(
    scope: SocialScope,
    ref: ArtifactRef,
  ): Promise<
    SocialScope &
      ArtifactRef & {
        bytes: Uint8Array;
        mime_type: string;
        size_bytes: number;
        is_aigc: boolean;
        provenance: Record<string, string>;
      }
  >;
}

export interface ExportedMedia {
  url: string;
  mime_type: "image/jpeg" | "image/png" | "image/webp" | "video/mp4";
  size_bytes: number;
  width: number;
  height: number;
  duration_seconds?: number;
  content_sha256: string;
  is_aigc: boolean;
  expires_at: string;
  artifact: ArtifactRef;
}

export class SocialMediaError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 422,
  ) {
    super(code);
    this.name = "SocialMediaError";
  }
}

/** Only the R2 overloads used here. A complete R2Bucket satisfies this port. */
export interface SocialMediaBucket {
  head: R2Bucket["head"];
  get(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional },
  ): Promise<R2ObjectBody | R2Object | null>;
  put(
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    options: R2PutOptions & { onlyIf: R2Conditional },
  ): Promise<R2Object | null>;
}

// Two owned byte buffers plus hashing/storage overhead must fit a Worker isolate.
// Larger exports require an external service that measures and streams media.
const INLINE_MAX_BYTES = 32 * 1024 * 1024;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")!.get!;
const typedArraySet = typedArrayPrototype.set as (this: Uint8Array, array: ArrayLike<number>) => void;

function snapshotBytes(value: unknown, expectedSize: number, maxBytes: number): Uint8Array<ArrayBuffer> {
  let length: number;
  try {
    if (typedArrayTag.call(value) !== "Uint8Array") throw TypeError();
    length = typedArrayLength.call(value) as number;
  } catch {
    throw new SocialMediaError("SOCIAL_MEDIA_INTEGRITY_FAILED", 409);
  }
  requireValue(
    Number.isSafeInteger(expectedSize) && expectedSize > 0 && expectedSize === length,
    "SOCIAL_MEDIA_INTEGRITY_FAILED",
    409,
  );
  requireValue(
    expectedSize <= maxBytes,
    "SOCIAL_MEDIA_MEASURED_STREAMING_EXPORTER_REQUIRED",
    413,
  );
  try {
    const out = new Uint8Array(new ArrayBuffer(length));
    typedArraySet.call(out, value as Uint8Array);
    return out;
  } catch {
    throw new SocialMediaError("SOCIAL_MEDIA_INTEGRITY_FAILED", 409);
  }
}
const SCHEMA = "spawn-social-export-v1";
const FETCH_PREFIX = "/_social/media/";
const STORAGE_PREFIX = "social-exports/v1/";
const HASH = /^(?:sha256:)?[a-f0-9]{64}$/;
const MIMES = new Set(["image/jpeg", "image/png", "image/webp", "video/mp4"]);
const PIN_FIELDS = [
  "room_id",
  "room_artifact_id",
  "room_revision",
  "room_content_hash",
] as const;

// The bounds SocialJournal and SocialExportCleanup apply to the same injected clock.
const validClock = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 8.64e15;

function requireValue(
  valid: unknown,
  code = "SOCIAL_MEDIA_INVALID",
  status = 422,
): asserts valid {
  if (!valid) throw new SocialMediaError(code, status);
}

// Identifiers must name something visible: trim() alone lets a value of
// only zero-width, Braille-blank, Hangul-filler, format or private-use
// characters through as an owner, project, artifact or room that renders
// as nothing. Same blank-rendering set as common.ts hasVisibleText.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115f\u1160\u3164\uffa0\p{White_Space}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Noncharacter_Code_Point}\uFFFC\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;

function identity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value.replace(BLANK_RENDERING, "").trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    new TextEncoder().encode(value).byteLength <= 160
  );
}

function hashHex(value: string): string {
  return value.replace(/^sha256:/, "");
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(result), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function snapshotRef(input: ArtifactRef): ArtifactRef {
  requireValue(
    input && identity(input.artifact_id) && HASH.test(input.content_sha256),
    "SOCIAL_MEDIA_ARTIFACT_INVALID",
  );
  const result: ArtifactRef = {
    artifact_id: input.artifact_id,
    content_sha256: input.content_sha256,
  };
  const pinned = PIN_FIELDS.some((field) => input[field] !== undefined);
  if (pinned) {
    requireValue(
      identity(input.room_id) &&
        identity(input.room_artifact_id) &&
        Number.isSafeInteger(input.room_revision) &&
        input.room_revision! > 0 &&
        typeof input.room_content_hash === "string" &&
        HASH.test(input.room_content_hash),
      "SOCIAL_MEDIA_ROOM_PIN_REQUIRED",
      409,
    );
    result.room_id = input.room_id;
    result.room_artifact_id = input.room_artifact_id;
    result.room_revision = input.room_revision;
    result.room_content_hash = input.room_content_hash;
  }
  return result;
}

function provenanceSnapshot(provenance: Record<string, string>): string {
  requireValue(
    provenance && typeof provenance === "object" && !Array.isArray(provenance),
    "SOCIAL_MEDIA_PROVENANCE_INVALID",
  );
  const keys = Object.keys(provenance).sort();
  requireValue(
    keys.length > 0 &&
      keys.length <= 32 &&
      keys.every(
        (key) =>
          identity(key) &&
          typeof provenance[key] === "string" &&
          provenance[key].length > 0 &&
          provenance[key].length <= 2048,
      ),
    "SOCIAL_MEDIA_PROVENANCE_INVALID",
  );
  // Store a digest, never a provider URL or private provenance text, in R2 metadata.
  const encoded = JSON.stringify(keys.map((key) => [key, provenance[key]]));
  requireValue(
    new TextEncoder().encode(encoded).byteLength <= 16 * 1024,
    "SOCIAL_MEDIA_PROVENANCE_INVALID",
  );
  return encoded;
}

interface Measurement {
  mime_type: ExportedMedia["mime_type"];
  width: number;
  height: number;
  duration_seconds?: number;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function imageDimensions(width: number, height: number) {
  requireValue(
    Number.isSafeInteger(width) &&
      Number.isSafeInteger(height) &&
      width > 0 &&
      height > 0 &&
      width * height <= 0xffffffff,
  );
  return { width, height };
}

function jpeg(bytes: Uint8Array): Measurement {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let frames = 0;
  let frameMarker = 0;
  let scans = 0;
  let components = 0;
  let componentIds: number[] = [];
  let componentBlocks: number[] = [];
  let width = 0;
  let height = 0;
  let markers = 0;
  let restartInterval = 0;
  let afterScan = false;
  let jfif = false;
  let exif = false;
  let adobeTransform: number | undefined;
  let iccCount = 0;
  const iccChunks = new Map<number, Uint8Array>();
  while (offset < bytes.length) {
    requireValue(++markers <= 4096 && bytes[offset++] === 0xff);
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    requireValue(offset < bytes.length);
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      requireValue(
        frames === 1 &&
          scans > 0 &&
          offset === bytes.length &&
          iccChunks.size === iccCount &&
          // The Adobe transform names the colour space of the frame's
          // components, so it must be one that component count can carry:
          // 0 alone for one component, 0/1 (RGB/YCbCr) for three, and
          // 0/2 (CMYK/YCCK) for four.
          (adobeTransform === undefined ||
            (components === 1
              ? adobeTransform === 0
              : components === 3
                ? adobeTransform <= 1
                : adobeTransform !== 1)),
      );
      if (iccCount > 0) {
        // Tiling the sequence is not enough: the assembled bytes must
        // be a readable ICC profile, a 128-byte header whose first
        // word is the profile size and which carries the "acsp"
        // signature at offset 36, as the WebP ICCP check requires.
        // Chunks may arrive out of order and split the header, so
        // read the header fields across the sequence order.
        let total = 0;
        const header: number[] = [];
        for (let sequence = 1; sequence <= iccCount; sequence++) {
          const chunk = iccChunks.get(sequence)!;
          total += chunk.length;
          for (const byte of chunk)
            if (header.length < 40) header.push(byte);
        }
        requireValue(
          total >= 128 &&
            ((header[0] << 24) |
              (header[1] << 16) |
              (header[2] << 8) |
              header[3]) >>>
              0 ===
              total &&
            ascii(Uint8Array.from(header), 36, 4) === "acsp",
        );
      }
      return { mime_type: "image/jpeg", ...imageDimensions(width, height) };
    }
    // Only the markers this inspector measures may carry a length it
    // skips by. RES (0x02-0xbf), JPG (0xc8) and JPGn (0xf0-0xfd) are
    // reserved with no parameters defined (ITU-T T.81 Table B.1), so
    // treating the next two bytes as a segment length invents a shape
    // no decoder agrees on. DHP (0xde) and EXP (0xdf) belong to the
    // hierarchical process, whose differential frames expand to
    // dimensions the single SOF here does not state; like the
    // unsupported SOF markers below, they are refused rather than
    // measured as a plain frame.
    requireValue(
      marker >= 0xc0 &&
        marker !== 0xc8 &&
        marker !== 0xd8 &&
        marker !== 0xde &&
        marker !== 0xdf &&
        !(marker >= 0xd0 && marker <= 0xd7) &&
        !(marker >= 0xf0 && marker <= 0xfd) &&
        offset + 2 <= bytes.length,
    );
    const length = view.getUint16(offset);
    requireValue(length >= 2 && offset + length <= bytes.length);
    const payload = offset + 2;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      requireValue([0xc0, 0xc1, 0xc2].includes(marker));
      frameMarker = marker;
      requireValue(++frames === 1 && length >= 11 && bytes[payload] === 8);
      height = view.getUint16(payload + 1);
      width = view.getUint16(payload + 3);
      components = bytes[payload + 5];
      requireValue(
        [1, 3, 4].includes(components) && length === 8 + 3 * components,
      );
      for (let i = 0; i < components; i++) {
        const sampling = bytes[payload + 7 + 3 * i];
        requireValue(
          [1, 2, 3, 4].includes(sampling >> 4) &&
            [1, 2, 3, 4].includes(sampling & 0x0f) &&
            bytes[payload + 8 + 3 * i] <= 3,
        );
      }
      componentIds = Array.from(
        { length: components },
        (_, i) => bytes[payload + 6 + 3 * i],
      );
      // A frame's component identifiers must be distinct (ITU-T T.81
      // Annex B.2.2): a scan selector names its component by id, so a
      // repeated id leaves the scan ambiguous.
      requireValue(new Set(componentIds).size === components);
      // Data units per MCU of each component: its sampling factors H x V.
      componentBlocks = Array.from({ length: components }, (_, i) => {
        const sampling = bytes[payload + 7 + 3 * i];
        return (sampling >> 4) * (sampling & 0x0f);
      });
      imageDimensions(width, height);
    }
    if (marker === 0xdb) {
      // A DQT segment carries one or more quantization tables, each a
      // precision/identifier byte (precision 0 or 1, identifier 0 to 3)
      // followed by 64 entries of that precision. Every entry Qk runs
      // 1 to 255 (8-bit) or 1 to 65535 (16-bit) (ITU-T T.81 Annex
      // B.2.4.1); a zero entry leaves dequantization with no divisor
      // step, so no decoder could use the table.
      let at = payload;
      requireValue(length > 2);
      while (at < offset + length) {
        const precision = bytes[at] >> 4;
        requireValue(precision <= 1 && (bytes[at] & 0x0f) <= 3);
        const entryBytes = precision + 1;
        requireValue(at + 1 + 64 * entryBytes <= offset + length);
        for (let i = 0; i < 64; i++) {
          const entry = at + 1 + i * entryBytes;
          requireValue(
            entryBytes === 1
              ? bytes[entry] > 0
              : bytes[entry] > 0 || bytes[entry + 1] > 0,
          );
        }
        at += 1 + 64 * entryBytes;
      }
      requireValue(at === offset + length);
    }
    if (marker === 0xc4) {
      // A DHT segment carries one or more Huffman tables, each a
      // class/identifier byte (class 0 DC or 1 AC, identifier 0 to 3)
      // followed by 16 count bytes and exactly sum(counts) symbols.
      let at = payload;
      let tables = 0;
      requireValue(length > 2);
      while (at < offset + length) {
        const table = bytes[at];
        requireValue((table >> 4) <= 1 && (table & 0x0f) <= 3);
        requireValue(at + 17 <= offset + length);
        let symbols = 0;
        // The counts must describe a code a decoder could use: at
        // least one symbol, at most the 256 byte values, and never
        // more codes of a length than the code space left by the
        // shorter lengths (the Kraft bound). A slot must also stay
        // unused at every length: filling one exactly assigns the
        // all-ones codeword JPEG reserves (ITU-T T.81 Annex C). Each
        // symbol byte may appear once, or it would hold two codewords
        // while another byte value holds none.
        let slots = 1;
        for (let i = 0; i < 16; i++) {
          const count = bytes[at + 1 + i];
          symbols += count;
          slots = slots * 2 - count;
          requireValue(slots > 0);
        }
        requireValue(symbols >= 1 && symbols <= 256);
        requireValue(at + 17 + symbols <= offset + length);
        requireValue(
          new Set(bytes.subarray(at + 17, at + 17 + symbols)).size ===
            symbols,
        );
        at += 17 + symbols;
        tables++;
      }
      requireValue(tables > 0 && at === offset + length);
    }
    if (marker === 0xcc) {
      // A DAC segment carries one or more arithmetic-conditioning tables
      // of two bytes each, so its payload length is even and non-empty.
      // Each table's first byte is the same Tc/Tb encoding as DHT/DQT
      // (class 0 DC or 1 AC, identifier 0 to 3).
      requireValue(length > 2 && (length - 2) % 2 === 0);
      for (let at = payload; at < offset + length; at += 2) {
        const table = bytes[at];
        requireValue((table >> 4) <= 1 && (table & 0x0f) <= 3);
      }
    }
    if (marker === 0xdd) {
      // A DRI segment carries exactly one 2-byte restart interval.
      requireValue(length === 4);
      restartInterval = view.getUint16(payload);
    }
    if (marker === 0xdc) {
      // A DNL segment redefines the number of lines (ITU-T T.81 Annex
      // B.2.5): it carries exactly one 2-byte line count and, when
      // present, shall immediately follow the first scan (Annex B.2.1).
      // This inspector measures the SOF height and does not decode the
      // scan, so a DNL naming any other height would leave the measured
      // height different from the height a DNL-aware reader reports;
      // only a DNL that confirms the SOF height, in its one legal
      // position, leaves the measurement unambiguous.
      requireValue(
        afterScan &&
          scans === 1 &&
          length === 4 &&
          view.getUint16(payload) === height,
      );
    }
    if (marker === 0xe0 && length >= 7) {
      // An APP0 segment that claims JFIF or its JFXX extension must
      // carry the header that name defines (JFIF 1.02): a 1.x version,
      // a density unit of 0, 1 or 2, nonzero densities, and exactly
      // the 3-byte-per-pixel thumbnail its dimensions declare. A
      // second JFIF header, or an extension with no header before
      // it, leaves readers two densities and thumbnails to pick from.
      const identifier = ascii(bytes, payload, 5);
      if (identifier === "JFIF\0") {
        requireValue(
          !jfif &&
            length >= 16 &&
            bytes[payload + 5] === 1 &&
            bytes[payload + 7] <= 2 &&
            view.getUint16(payload + 8) > 0 &&
            view.getUint16(payload + 10) > 0 &&
            length ===
              16 + 3 * bytes[payload + 12] * bytes[payload + 13],
        );
        jfif = true;
      } else if (identifier === "JFXX\0") {
        const extension = bytes[payload + 5];
        requireValue(jfif && [0x10, 0x11, 0x13].includes(extension));
        if (extension === 0x10)
          // The extension thumbnail is a whole JPEG stream.
          requireValue(
            length >= 10 &&
              bytes[payload + 6] === 0xff &&
              bytes[payload + 7] === 0xd8 &&
              bytes[offset + length - 2] === 0xff &&
              bytes[offset + length - 1] === 0xd9,
          );
        else
          requireValue(
            length >= 10 &&
              length ===
                10 +
                  (extension === 0x11 ? 768 : 0) +
                  (extension === 0x11 ? 1 : 3) *
                    bytes[payload + 6] *
                    bytes[payload + 7],
          );
      }
    }
    if (
      marker === 0xe1 &&
      length >= 8 &&
      ascii(bytes, payload, 6) === "Exif\0\0"
    ) {
      // An APP1 segment that claims Exif must carry the TIFF header that
      // name defines, as the PNG eXIf chunk check requires: a byte order
      // (II or MM), the 42 magic in that order, and a first IFD offset
      // inside the segment. A second Exif header leaves readers two to
      // pick from. Other APP1 identifiers (XMP) stay generic.
      const tiff = payload + 6;
      const tiffLength = length - 8;
      requireValue(!exif && tiffLength >= 8);
      const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
      requireValue(little || big);
      const ifd = little
        ? view.getUint32(tiff + 4, true)
        : view.getUint32(tiff + 4);
      requireValue(
        (little
          ? bytes[tiff + 2] === 42 && bytes[tiff + 3] === 0
          : bytes[tiff + 2] === 0 && bytes[tiff + 3] === 42) &&
          ifd >= 8 &&
          ifd < tiffLength,
      );
      exif = true;
    }
    if (
      marker === 0xe2 &&
      length >= 14 &&
      ascii(bytes, payload, 12) === "ICC_PROFILE\0"
    ) {
      // An ICC profile too large for one APP2 segment is split into
      // chunks numbered 1..count after the identifier; the profile
      // only exists once every chunk has arrived exactly once, all
      // agreeing on the count, each carrying profile bytes.
      const sequence = bytes[payload + 12];
      const count = bytes[payload + 13];
      requireValue(
        length > 16 &&
          count > 0 &&
          sequence >= 1 &&
          sequence <= count &&
          (iccCount === 0 || iccCount === count) &&
          !iccChunks.has(sequence),
      );
      iccCount = count;
      iccChunks.set(sequence, bytes.subarray(payload + 14, offset + length));
    }
    if (
      marker === 0xee &&
      length >= 7 &&
      ascii(bytes, payload, 5) === "Adobe"
    ) {
      // An APP14 segment that claims Adobe must carry the fixed header
      // that name defines: version 100, two flag words, and a transform
      // byte of 0, 1 or 2 (Adobe Technical Note 5116). Decoders pick the
      // colour space from that byte, so a truncated, duplicated or
      // out-of-range header leaves the frame's colours ambiguous. Its
      // fit against the component count is checked at EOI above, since
      // APP14 may precede the frame header.
      requireValue(
        adobeTransform === undefined &&
          length === 14 &&
          view.getUint16(payload + 5) === 100 &&
          bytes[payload + 11] <= 2,
      );
      adobeTransform = bytes[payload + 11];
    }
    offset += length;
    if (marker === 0xda) {
      const count = bytes[payload];
      requireValue(
        frames === 1 &&
          count > 0 &&
          count <= components &&
          length === 6 + 2 * count,
      );
      // Each scan selector must name a distinct frame component.
      const selectors = Array.from(
        { length: count },
        (_, i) => bytes[payload + 1 + 2 * i],
      );
      requireValue(
        new Set(selectors).size === count &&
          selectors.every((id) => componentIds.includes(id)),
      );
      // An interleaved scan (more than one component) codes each MCU as
      // the components' H x V data units together, at most 10 in all
      // (ITU-T T.81 Annex B.2.3). libjpeg-turbo stops on a larger MCU
      // ("Sampling factors too large for interleaved scan").
      requireValue(
        count === 1 ||
          selectors.reduce(
            (sum, id) => sum + componentBlocks[componentIds.indexOf(id)],
            0,
          ) <= 10,
      );
      // Each selector's second byte packs the DC and AC Huffman table
      // identifiers (Td/Ta, ITU-T T.81 Annex B.2.3), each 0 to 3 like
      // the DHT identifiers above; a larger nibble names a table no
      // DHT segment could define. A baseline (SOF0) scan is narrower
      // still: Table B.3 limits each of Td/Ta to 0 or 1 there.
      const tableLimit = frameMarker === 0xc0 ? 1 : 3;
      for (let i = 0; i < count; i++) {
        const tables = bytes[payload + 2 + 2 * i];
        requireValue(
          (tables >> 4) <= tableLimit && (tables & 0x0f) <= tableLimit,
        );
      }
      // The last three header bytes hold the spectral selection Ss/Se and
      // the successive-approximation bits Ah/Al (ITU-T T.81 Annex B.2.3,
      // G.1.1.1). A progressive (SOF2) scan codes either the DC band alone
      // (Ss = Se = 0) or one AC band of a single component
      // (1 <= Ss <= Se <= 63); a refinement scan adds exactly one bit
      // (Al = Ah - 1), and Al runs 0 to 13. libjpeg-turbo stops on any
      // other combination ("Invalid progressive parameters"). Sequential
      // decoders only warn about these bytes, so they stay unchecked there.
      if (frameMarker === 0xc2) {
        const ss = bytes[payload + 1 + 2 * count];
        const se = bytes[payload + 2 + 2 * count];
        const ah = bytes[payload + 3 + 2 * count] >> 4;
        const al = bytes[payload + 3 + 2 * count] & 0x0f;
        requireValue(
          (ss === 0 ? se === 0 : ss <= se && se <= 63 && count === 1) &&
            (ah === 0 || al === ah - 1) &&
            al <= 13,
        );
      }
      scans++;
      let entropy = 0;
      let expectedRestart = 0;
      // Stuffed bytes and restart markers belong to the scan. Every other marker
      // resumes the bounded segment parser, including later progressive scans.
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          entropy++;
          continue;
        }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        requireValue(next < bytes.length);
        if (bytes[next] === 0) {
          entropy++;
          offset = next + 1;
        } else if (bytes[next] >= 0xd0 && bytes[next] <= 0xd7) {
          // Restart markers exist only under a DRI restart interval, and
          // cycle RST0 to RST7 within each scan (ITU-T T.81 Annex B.2.1):
          // a marker with no interval, or out of sequence, is not a scan
          // a decoder can resynchronise from the way the interval promises.
          requireValue(
            restartInterval > 0 && bytes[next] === 0xd0 + expectedRestart,
          );
          expectedRestart = (expectedRestart + 1) % 8;
          entropy++;
          offset = next + 1;
        } else break;
      }
      requireValue(entropy > 0);
      afterScan = true;
    } else {
      afterScan = false;
    }
  }
  throw new SocialMediaError("SOCIAL_MEDIA_INVALID");
}

function png(bytes: Uint8Array): Measurement {
  requireValue(
    bytes.length >= 45 &&
      [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value),
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
    let value = initial;
    for (let bit = 0; bit < 8; bit++)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  let offset = 8;
  let count = 0;
  let width = 0;
  let height = 0;
  let color = 0;
  let depth = 0;
  let palette = false;
  let paletteEntries = 0;
  let transparency = false;
  const singletons = new Set<string>();
  const suggestedPalettes = new Set<string>();
  const hdrExif = new Set<string>();
  let imageData = 0;
  let dataStarted = false;
  let dataEnded = false;
  while (offset < bytes.length) {
    requireValue(++count <= 4096 && offset + 12 <= bytes.length);
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    const start = offset + 8;
    const end = start + length;
    requireValue(
      length <= 0x7fffffff &&
        end + 4 <= bytes.length &&
        /^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type),
    );
    requireValue(
      !["acTL", "fcTL", "fdAT"].includes(type),
      "SOCIAL_MEDIA_ANIMATED_IMAGE_UNSUPPORTED",
      415,
    );
    let crc = 0xffffffff;
    for (let at = offset + 4; at < end; at++)
      crc = crcTable[(crc ^ bytes[at]) & 0xff] ^ (crc >>> 8);
    requireValue((crc ^ 0xffffffff) >>> 0 === view.getUint32(end));
    if (type === "IHDR") {
      requireValue(count === 1 && length === 13);
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      imageDimensions(width, height);
      requireValue(width <= 0x7fffffff && height <= 0x7fffffff);
      depth = bytes[start + 8];
      color = bytes[start + 9];
      const depths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      requireValue(
        Object.hasOwn(depths, color) &&
          depths[color].includes(depth) &&
          bytes[start + 10] === 0 &&
          bytes[start + 11] === 0 &&
          bytes[start + 12] <= 1,
      );
    } else {
      requireValue(count > 1 && width > 0);
      if (type === "PLTE") {
        // tRNS and bKGD follow PLTE even when PLTE is only a suggested palette
        // (truecolour); one already seen makes this PLTE misplaced.
        requireValue(
          !palette &&
            !transparency &&
            !singletons.has("bKGD") &&
            !dataStarted &&
            color !== 0 &&
            color !== 4 &&
            length > 0 &&
            length % 3 === 0 &&
            length <= 768 &&
            (color !== 3 || length / 3 <= 2 ** depth),
        );
        palette = true;
        paletteEntries = length / 3;
      } else if (type === "tRNS") {
        // tRNS (ISO/IEC 15948) declares transparency the colour type does
        // not already carry: a 2-byte grey sample for type 0, three 2-byte
        // RGB samples for type 2, or one alpha byte per palette entry for
        // type 3. Types 4 and 6 have an alpha channel and must not carry
        // it. It appears at most once, after PLTE and before IDAT.
        requireValue(
          !transparency &&
            !dataStarted &&
            (color === 0
              ? length === 2
              : color === 2
                ? length === 6
                : color === 3 &&
                  palette &&
                  length >= 1 &&
                  length <= paletteEntries),
        );
        // PNG3 section 11.3.1.1 requires decoders to mask unused high
        // sample bits. They do not make the image structurally invalid.
        transparency = true;
      } else if (type === "pCAL") {
        // pCAL (PNG Extensions 1.2) calibrates sample values: a keyword
        // calibration name, the original sample minimum and maximum as
        // signed 32-bit integers (which must differ), an equation type
        // (0-3) fixing the parameter count (2, 3, 3 or 4), a Latin-1
        // unit name, then that many ASCII floating-point parameters,
        // each null-separated. It appears at most once and precedes
        // IDAT, as mods/check.mjs already requires of a preview PNG.
        // Treating it as generic ancillary let a malformed name,
        // identical limits, a bad equation or parameter count, a
        // non-numeric parameter, a duplicate, or one placed after IDAT
        // measure as a valid PNG. Parameters are checked as text, never
        // rounded through Number, so 1e999 and -2e-999 stay numbers
        // instead of over/underflowing.
        requireValue(!singletons.has(type) && !dataStarted);
        singletons.add(type);
        const floatOk = (from: number, to: number) => {
          let state = "start";
          let digits = false;
          for (let at = from; at < to; at++) {
            const byte = bytes[at];
            if (byte >= 48 && byte <= 57) {
              if (state === "exponent" || state === "exponent-sign")
                state = "exponent-digits";
              else if (state !== "exponent-digits") {
                digits = true;
                if (state === "start" || state === "sign") state = "integer";
              }
            } else if ((byte === 43 || byte === 45) && state === "start")
              state = "sign";
            else if ((byte === 43 || byte === 45) && state === "exponent")
              state = "exponent-sign";
            else if (
              byte === 46 &&
              ["start", "sign", "integer"].includes(state)
            )
              state = "fraction";
            else if (
              (byte === 69 || byte === 101) &&
              digits &&
              ["integer", "fraction"].includes(state)
            )
              state = "exponent";
            else return false;
          }
          return (
            digits &&
            ["integer", "fraction", "exponent-digits"].includes(state)
          );
        };
        let nameEnd = start;
        while (nameEnd < end && bytes[nameEnd] !== 0) nameEnd++;
        const name = bytes.subarray(start, nameEnd);
        requireValue(
          nameEnd < end &&
            name.length >= 1 &&
            name.length <= 79 &&
            nameEnd + 11 <= end &&
            name.every((byte) => (byte >= 32 && byte <= 126) || byte >= 161) &&
            name[0] !== 32 &&
            name[name.length - 1] !== 32 &&
            !name.some((byte, i) => byte === 32 && name[i + 1] === 32),
        );
        const equation = bytes[nameEnd + 9];
        const parameters = bytes[nameEnd + 10];
        requireValue(
          equation <= 3 &&
            parameters === [2, 3, 3, 4][equation] &&
            view.getInt32(nameEnd + 1) !== view.getInt32(nameEnd + 5),
        );
        let at = nameEnd + 11;
        while (at < end && bytes[at] !== 0) {
          requireValue(bytes[at] >= 32 && (bytes[at] <= 126 || bytes[at] >= 161));
          at++;
        }
        requireValue(at < end);
        at++;
        for (let i = 0; i < parameters; i++) {
          let stop = at;
          if (i === parameters - 1) stop = end;
          else while (stop < end && bytes[stop] !== 0) stop++;
          requireValue(stop > at && stop <= end && floatOk(at, stop));
          at = stop + 1;
        }
      } else if (type === "sCAL") {
        // sCAL (PNG Extensions 1.2) declares the physical scale: a unit
        // specifier (1 = metre, 2 = radian), then the positive ASCII
        // floating-point pixel width and height separated by a null byte.
        // It appears at most once and precedes IDAT, as mods/check.mjs
        // already requires of a preview PNG. Treating it as generic
        // ancillary let a zero, negative or non-numeric scale, a bad
        // unit, a duplicate, or one placed after IDAT measure as a
        // valid PNG. The numbers are checked as text, never rounded
        // through Number, so 1e-999 stays positive and 1e999 stays a
        // number instead of under/overflowing.
        requireValue(!singletons.has(type) && !dataStarted);
        singletons.add(type);
        const separator = bytes.indexOf(0, start + 1);
        const positiveFloat = (from: number, to: number) => {
          let state = "start";
          let digits = false;
          let nonzero = false;
          let negative = false;
          for (let at = from; at < to; at++) {
            const byte = bytes[at];
            if (byte >= 48 && byte <= 57) {
              if (state === "exponent" || state === "exponent-sign")
                state = "exponent-digits";
              else if (state !== "exponent-digits") {
                digits = true;
                nonzero ||= byte !== 48;
                if (state === "start" || state === "sign") state = "integer";
              }
            } else if ((byte === 43 || byte === 45) && state === "start") {
              negative = byte === 45;
              state = "sign";
            } else if ((byte === 43 || byte === 45) && state === "exponent")
              state = "exponent-sign";
            else if (
              byte === 46 &&
              ["start", "sign", "integer"].includes(state)
            )
              state = "fraction";
            else if (
              (byte === 69 || byte === 101) &&
              digits &&
              ["integer", "fraction"].includes(state)
            )
              state = "exponent";
            else return false;
          }
          return (
            digits &&
            ["integer", "fraction", "exponent-digits"].includes(state) &&
            !negative &&
            nonzero
          );
        };
        requireValue(
          (bytes[start] === 1 || bytes[start] === 2) &&
            separator > start + 1 &&
            separator < end &&
            positiveFloat(start + 1, separator) &&
            positiveFloat(separator + 1, end),
        );
      } else if (
        ["gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "hIST", "pHYs", "tIME", "oFFs", "sTER"].includes(type)
      ) {
        // Known singleton ancillary chunks (ISO/IEC 15948): each appears at
        // most once, with a fixed length (or one the colour type fixes) and
        // a fixed place relative to PLTE/IDAT. The colour chunks precede
        // PLTE; bKGD/hIST follow it; all but tIME precede IDAT. Treating
        // them as generic ancillary let duplicated, misplaced or truncated
        // colour metadata measure as a valid PNG.
        requireValue(!singletons.has(type));
        singletons.add(type);
        if (type === "tIME") {
          // A real calendar date, not just field ranges: the day must
          // exist in that month of that year, so February 31 and
          // April 31 are refused and February 29 only passes in a
          // leap year (the mods preview checker applies the same rule).
          const year = (bytes[start] << 8) | bytes[start + 1];
          const leapYear =
            year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
          const daysInMonth =
            [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
              bytes[start + 2] - 1
            ] ?? 0;
          requireValue(
            length === 7 &&
              bytes[start + 2] >= 1 && bytes[start + 2] <= 12 &&
              bytes[start + 3] >= 1 && bytes[start + 3] <= daysInMonth &&
              bytes[start + 4] <= 23 &&
              bytes[start + 5] <= 59 &&
              bytes[start + 6] <= 60,
          );
        } else if (type === "bKGD" || type === "hIST") {
          requireValue(!dataStarted && (color !== 3 || palette));
          if (type === "hIST") {
            requireValue(palette && length === paletteEntries * 2);
          } else if (color === 3) {
            requireValue(length === 1 && bytes[start] < paletteEntries);
          } else {
            requireValue(length === (color === 0 || color === 4 ? 2 : 6));
            // PNG3 section 11.3.4.1 likewise ignores unused high sample bits.
          }
        } else if (type === "pHYs") {
          requireValue(
            !dataStarted && length === 9 && bytes[start + 8] <= 1,
          );
        } else if (type === "oFFs" || type === "sTER") {
          // PNG extension chunks (the mods preview checker enforces the
          // same rule): oFFs carries signed x/y offsets and a unit byte
          // (0 = pixel, 1 = micrometre) in nine bytes; sTER carries one
          // stereoscopic mode byte (0 or 1). Both are singletons that
          // precede IDAT, so a duplicated, misplaced or malformed one
          // must not measure as a valid PNG.
          requireValue(
            !dataStarted &&
              (type === "oFFs"
                ? length === 9 && bytes[start + 8] <= 1
                : length === 1 && bytes[start] <= 1),
          );
        } else {
          requireValue(
            !palette &&
              !dataStarted &&
              (type === "sBIT" || !hdrExif.has("cICP")),
          );
          if (type === "gAMA") requireValue(length === 4);
          // cHRM stores eight CIE x/y chromaticities times 100000, so
          // no stored value can exceed 100000 (x and y are at most 1);
          // the mDCV check below bounds its x50000 values the same way.
          else if (type === "cHRM")
            requireValue(
              length === 32 &&
                Array.from({ length: 8 }, (_, i) =>
                  view.getUint32(start + 4 * i),
                ).every((value) => value <= 100000),
            );
          else if (type === "sRGB")
            requireValue(length === 1 && bytes[start] <= 3);
          else if (type === "iCCP") {
            // Profile name (1-79 printable Latin-1 bytes, no leading,
            // trailing or consecutive spaces -- the PNG keyword rule the
            // text chunks below and mods/check.mjs already enforce), a
            // null separator, compression method 0, then the profile.
            const separator = bytes.indexOf(0, start);
            const name = bytes.subarray(start, separator);
            requireValue(
              separator > start &&
                separator - start <= 79 &&
                separator + 2 < end &&
                bytes[separator + 1] === 0 &&
                name.every(
                  (byte, i) =>
                    ((byte >= 32 && byte <= 126) || byte >= 161) &&
                    !(byte === 32 && (i === 0 || i === name.length - 1 || name[i - 1] === 32)),
                ),
            );
          } else {
            // sBIT: one significant-bits byte per channel, 1..bit depth
            // (palette entries are 8-bit, so type 3 allows 1..8).
            const channels = color === 0 ? 1 : color === 4 ? 2 : color === 6 ? 4 : 3;
            const limit = color === 3 ? 8 : depth;
            requireValue(
              length === channels &&
                bytes
                  .subarray(start, end)
                  .every((value) => value >= 1 && value <= limit),
            );
          }
        }
        if (dataStarted) dataEnded = true;
      } else if (["cICP", "mDCV", "cLLI", "eXIf"].includes(type)) {
        // PNG third-edition HDR/EXIF ancillary chunks: each appears at most
        // once, cICP/mDCV/cLLI precede PLTE and IDAT, and eXIf precedes
        // IDAT. Their payloads have fixed shapes (cICP 4 bytes with matrix
        // coefficients 0 for RGB and a 0/1 range flag, mDCV 24 bytes with
        // chromaticities stored x50000, cLLI 8 bytes, eXIf a TIFF header),
        // so duplicated, misplaced or truncated metadata must not measure
        // as a valid PNG.
        requireValue(!hdrExif.has(type) && !dataStarted);
        hdrExif.add(type);
        if (type === "eXIf") {
          requireValue(length >= 8);
          const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
          const big = bytes[start] === 0x4d && bytes[start + 1] === 0x4d;
          requireValue(little || big);
          const ifd = little
            ? view.getUint32(start + 4, true)
            : view.getUint32(start + 4);
          requireValue(
            (little
              ? bytes[start + 2] === 42 && bytes[start + 3] === 0
              : bytes[start + 2] === 0 && bytes[start + 3] === 42) &&
              ifd >= 8 &&
              // The IFD opens with a 2-byte entry count, so an offset
              // leaving only one byte in the chunk names no readable IFD
              // (the mods preview checker refuses the same shape).
              ifd + 2 <= length,
          );
        } else {
          requireValue(!palette);
          if (type === "cICP")
            requireValue(
              length === 4 &&
                bytes[start + 2] === 0 &&
                bytes[start + 3] <= 1 &&
                !["gAMA", "cHRM", "sRGB", "iCCP"].some((chunk) =>
                  singletons.has(chunk),
                ),
            );
          else if (type === "cLLI") requireValue(length === 8);
          else
            requireValue(
              length === 24 &&
                Array.from({ length: 8 }, (_, i) =>
                  view.getUint16(start + 2 * i),
                ).every((value) => value <= 50000),
            );
        }
      } else if (type === "IDAT") {
        requireValue(!dataEnded && (color !== 3 || palette));
        dataStarted = true;
        imageData += length;
      } else if (type === "IEND") {
        requireValue(length === 0 && imageData > 0 && end + 4 === bytes.length);
        return { mime_type: "image/png", width, height };
      } else if (["tEXt", "zTXt", "iTXt", "sPLT"].includes(type)) {
        // Text chunks and sPLT (ISO/IEC 15948) open with a 1-79 byte
        // printable Latin-1 keyword (the palette name for sPLT): no
        // leading, trailing, or consecutive spaces, then a null separator.
        // They were previously measured as generic ancillary chunks, so a
        // missing separator, an over-long keyword, or a malformed body all
        // passed as a valid image.
        let separator = start;
        while (separator < end && bytes[separator] !== 0) separator++;
        const keyword = bytes.subarray(start, separator);
        requireValue(
          separator < end &&
            keyword.length >= 1 &&
            keyword.length <= 79 &&
            keyword.every(
              (byte) => (byte >= 32 && byte <= 126) || byte >= 161,
            ) &&
            keyword[0] !== 32 &&
            keyword[keyword.length - 1] !== 32 &&
            !keyword.some(
              (byte, i) => byte === 32 && keyword[i + 1] === 32,
            ),
        );
        const body = separator + 1;
        if (type === "zTXt") {
          // One compression-method byte (0 = deflate) and compressed text.
          requireValue(body + 1 < end && bytes[body] === 0);
        } else if (type === "iTXt") {
          // Compression flag (0/1), compression method (0), a
          // null-terminated language tag, a null-terminated UTF-8
          // translated keyword, then UTF-8 text. The language tag is
          // an ASCII string of letters, digits and hyphens (ISO/IEC
          // 15948, the charset mods/check.mjs already enforces); it
          // may be empty, but a control or non-ASCII byte in it names
          // no language a reader could match the text against.
          requireValue(
            body + 1 < end &&
              bytes[body] <= 1 &&
              bytes[body + 1] === 0,
          );
          let cursor = body + 2;
          let afterHyphen = false;
          while (cursor < end && bytes[cursor] !== 0) {
            const byte = bytes[cursor];
            if (byte === 45) {
              requireValue(cursor > body + 2 && !afterHyphen);
              afterHyphen = true;
            } else {
              requireValue(
                (byte >= 48 && byte <= 57) ||
                  (byte >= 65 && byte <= 90) ||
                  (byte >= 97 && byte <= 122),
              );
              afterHyphen = false;
            }
            cursor++;
          }
          requireValue(cursor < end && !afterHyphen);
          const translated = ++cursor;
          while (cursor < end && bytes[cursor] !== 0) cursor++;
          requireValue(cursor < end);
          const utf8 = new TextDecoder("utf-8", { fatal: true });
          try {
            utf8.decode(bytes.subarray(translated, cursor));
            // Compression flag 1: the text is DEFLATE data, not UTF-8;
            // only uncompressed text can be UTF-8-validated directly.
            if (bytes[body] === 0)
              utf8.decode(bytes.subarray(cursor + 1, end));
          } catch {
            requireValue(false);
          }
        } else if (type === "sPLT") {
          // A suggested palette precedes IDAT, its name is unique among
          // sPLT chunks, and the entries after the 8/16 sample-depth byte
          // are whole 6-byte (8-bit) or 10-byte (16-bit) RGBA+frequency
          // records.
          const name = ascii(bytes, start, keyword.length);
          const entry = bytes[body] === 8 ? 6 : bytes[body] === 16 ? 10 : 0;
          requireValue(
            !dataStarted &&
              !suggestedPalettes.has(name) &&
              entry > 0 &&
              end - body - 1 >= entry &&
              (end - body - 1) % entry === 0,
          );
          suggestedPalettes.add(name);
        }
        if (dataStarted) dataEnded = true;
      } else {
        requireValue(type[0] === type[0].toLowerCase());
        if (dataStarted) dataEnded = true;
      }
    }
    offset = end + 4;
  }
  throw new SocialMediaError("SOCIAL_MEDIA_INVALID");
}

// A readable XMP packet is well-formed XML whose one root element is
// exactly x:xmpmeta, optionally wrapped in xpacket processing
// instructions. Substring checks cannot establish that: an xmpmetafoo
// element, a closing tag before the body, or an unclosed inner RDF all
// contain the right substrings. No XML parser is available to this
// inspector, so walk the markup with an element stack: exact names,
// quoted attributes, and every element closed in order. A self-closing
// root carries no packet body and is refused, as before.
function xmpPacket(packet: string): boolean {
  const name = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/;
  const reference = /^&(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);/;
  const references = (text: string) => {
    for (let i = text.indexOf("&"); i >= 0; i = text.indexOf("&", i + 1))
      if (!reference.test(text.slice(i))) return false;
    return true;
  };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\uFFFE\uFFFF]/.test(packet))
    return false;
  const stack: string[] = [];
  let root = false;
  let closed = false;
  let at = 0;
  while (at < packet.length) {
    const lt = packet.indexOf("<", at);
    const text = packet.slice(at, lt < 0 ? packet.length : lt);
    if (((!root || closed) && text.trim()) || text.includes("]]>"))
      return false;
    if (!references(text)) return false;
    if (lt < 0) break;
    if (packet.startsWith("<!--", lt)) {
      const end = packet.indexOf("-->", lt + 4);
      if (end < 0 || packet.slice(lt + 4, end).includes("--")) return false;
      at = end + 3;
      continue;
    }
    if (packet.startsWith("<![CDATA[", lt)) {
      if (!root || closed) return false;
      const end = packet.indexOf("]]>", lt + 9);
      if (end < 0) return false;
      at = end + 3;
      continue;
    }
    if (packet.startsWith("<?", lt)) {
      const pi = name.exec(packet.slice(lt + 2));
      if (!pi) return false;
      const after = packet[lt + 2 + pi[0].length];
      if (after !== "?" && !/\s/.test(after ?? "")) return false;
      // Outside the root only the xpacket wrapper (and an XML
      // declaration first) belongs; inside, any instruction but xml.
      if (pi[0] === "xml" ? lt !== 0 : (!root || closed) && pi[0] !== "xpacket")
        return false;
      const end = packet.indexOf("?>", lt + 2 + pi[0].length);
      if (end < 0) return false;
      at = end + 2;
      continue;
    }
    if (packet.startsWith("<!", lt)) return false;
    if (packet.startsWith("</", lt)) {
      const tag = name.exec(packet.slice(lt + 2));
      if (!tag) return false;
      let i = lt + 2 + tag[0].length;
      while (/\s/.test(packet[i] ?? "")) i++;
      if (packet[i] !== ">" || stack.pop() !== tag[0]) return false;
      if (stack.length === 0) closed = true;
      at = i + 1;
      continue;
    }
    const tag = name.exec(packet.slice(lt + 1));
    if (!tag || closed || (!root && tag[0] !== "x:xmpmeta")) return false;
    let i = lt + 1 + tag[0].length;
    const attributes = new Set<string>();
    for (;;) {
      let spaced = false;
      while (/\s/.test(packet[i] ?? "")) {
        i++;
        spaced = true;
      }
      if (packet.startsWith("/>", i)) {
        if (!root) return false;
        at = i + 2;
        break;
      }
      if (packet[i] === ">") {
        if (stack.length >= 256) return false;
        stack.push(tag[0]);
        root = true;
        at = i + 1;
        break;
      }
      if (!spaced) return false;
      const attribute = name.exec(packet.slice(i));
      if (!attribute || attributes.has(attribute[0])) return false;
      attributes.add(attribute[0]);
      i += attribute[0].length;
      while (/\s/.test(packet[i] ?? "")) i++;
      if (packet[i] !== "=") return false;
      i++;
      while (/\s/.test(packet[i] ?? "")) i++;
      const quote = packet[i];
      if (quote !== '"' && quote !== "'") return false;
      const end = packet.indexOf(quote, i + 1);
      const value = packet.slice(i + 1, end);
      if (end < 0 || value.includes("<") || !references(value)) return false;
      i = end + 1;
    }
  }
  return root && closed && stack.length === 0;
}

function webp(bytes: Uint8Array): Measurement {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireValue(
    bytes.length >= 20 &&
      ascii(bytes, 0, 4) === "RIFF" &&
      ascii(bytes, 8, 4) === "WEBP" &&
      view.getUint32(4, true) + 8 === bytes.length,
  );
  let offset = 12;
  let count = 0;
  let canvas: { width: number; height: number } | undefined;
  let frame: { width: number; height: number } | undefined;
  let featureFlags = 0;
  let lossless = false;
  let losslessAlpha = false;
  const extended = new Set<string>();
  while (offset < bytes.length) {
    requireValue(++count <= 4096 && offset + 8 <= bytes.length);
    const type = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    requireValue(end + (length & 1) <= bytes.length);
    if (length & 1) requireValue(bytes[end] === 0);
    requireValue(
      type !== "ANIM" && type !== "ANMF",
      "SOCIAL_MEDIA_ANIMATED_IMAGE_UNSUPPORTED",
      415,
    );
    if (type === "VP8X") {
      requireValue(count === 1 && length === 10 && !canvas);
      requireValue(
        !(bytes[start] & 0x02),
        "SOCIAL_MEDIA_ANIMATED_IMAGE_UNSUPPORTED",
        415,
      );
      requireValue(
        !(bytes[start] & 0xc1) &&
          bytes[start + 1] === 0 &&
          bytes[start + 2] === 0 &&
          bytes[start + 3] === 0,
      );
      featureFlags = bytes[start];
      const u24 = (at: number) =>
        bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
      canvas = imageDimensions(u24(start + 4) + 1, u24(start + 7) + 1);
    } else if (type === "VP8 ") {
      requireValue(!frame && length > 10);
      const tag =
        bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16);
      requireValue(
        !(tag & 1) &&
          tag & 0x10 &&
          ((tag >>> 1) & 7) <= 3 &&
          tag >>> 5 <= length - 10 &&
          bytes[start + 3] === 0x9d &&
          bytes[start + 4] === 0x01 &&
          bytes[start + 5] === 0x2a,
      );
      frame = imageDimensions(
        view.getUint16(start + 6, true) & 0x3fff,
        view.getUint16(start + 8, true) & 0x3fff,
      );
    } else if (type === "VP8L") {
      requireValue(!frame && length > 5 && bytes[start] === 0x2f);
      const bits = view.getUint32(start + 1, true);
      requireValue(bits >>> 29 === 0);
      lossless = true;
      losslessAlpha = ((bits >>> 28) & 1) === 1;
      frame = imageDimensions(
        (bits & 0x3fff) + 1,
        ((bits >>> 14) & 0x3fff) + 1,
      );
    } else if (["ICCP", "ALPH", "EXIF", "XMP "].includes(type)) {
      // Only the reconstruction and colour chunks have a mandatory
      // order: the colour profile and the alpha bitstream belong before
      // the frame chunk, and the profile before the alpha bitstream
      // (RFC 9649 section 2.7 lists 'VP8X', 'ICCP', 'ANIM', 'ANMF',
      // 'ALPH', then the bitstream, and readers should fail on any
      // other order). Metadata (EXIF/XMP) may sit on either side of
      // the frame. Each may appear at most once.
      // A zero-length chunk satisfies its VP8X flag below while carrying
      // nothing to decode: an empty ALPH has not even its one-byte alpha
      // header, an empty ICCP is not a profile, and empty EXIF/XMP chunks
      // hold no metadata packet. The flag must name data that is present.
      requireValue(
        length > 0 &&
          ((type !== "ICCP" && type !== "ALPH") || !frame) &&
          (type !== "ICCP" || !extended.has("ALPH")) &&
          !extended.has(type),
      );
      if (type === "ALPH") {
        const header = bytes[start];
        requireValue(
          (header & 0xc0) === 0 &&
            (header & 0x03) <= 1 &&
            ((header >> 4) & 0x03) <= 1 &&
            ((header & 0x03) === 1
              ? length > 1
              : canvas !== undefined &&
                length - 1 === canvas.width * canvas.height),
        );
      }
      if (type === "EXIF") {
        // The EXIF chunk holds a TIFF header, as the PNG eXIf check
        // requires: a byte order (II or MM), the 42 magic in that order,
        // and a first IFD offset inside the chunk whose declared entries
        // (12 bytes each) and next-IFD offset fit before the chunk ends.
        // Bytes behind the VP8X flag that no metadata reader can parse
        // are not an EXIF packet.
        requireValue(length >= 8);
        const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
        const big = bytes[start] === 0x4d && bytes[start + 1] === 0x4d;
        requireValue(little || big);
        const ifd = little
          ? view.getUint32(start + 4, true)
          : view.getUint32(start + 4);
        requireValue(
          (little
            ? bytes[start + 2] === 42 && bytes[start + 3] === 0
            : bytes[start + 2] === 0 && bytes[start + 3] === 42) &&
            ifd >= 8 &&
            ifd + 2 <= length,
        );
        const entries = view.getUint16(start + ifd, little);
        requireValue(ifd + 2 + entries * 12 + 4 <= length);
      }
      if (type === "ICCP") {
        // The chunk payload is an ICC profile: a 128-byte header whose
        // first word is the profile size in bytes and which carries the
        // "acsp" signature at offset 36. Anything shorter, mis-sized, or
        // unsigned is not a profile a colour reader can apply, however
        // confidently the VP8X flag declares one.
        requireValue(
          length >= 128 &&
            view.getUint32(start, false) === length &&
            ascii(bytes, start + 36, 4) === "acsp",
        );
      }
      if (type === "XMP ") {
        // The chunk holds an XMP packet: UTF-8 XML whose serialization
        // is an x:xmpmeta element, usually wrapped in xpacket
        // processing instructions. Non-empty garbage satisfies the
        // VP8X flag above while naming no metadata a reader could
        // parse, the same gap an unreadable EXIF or ICCP chunk left.
        let packet: string;
        try {
          packet = new TextDecoder("utf-8", { fatal: true })
            .decode(bytes.subarray(start, end))
            .trim();
        } catch {
          packet = "";
        }
        requireValue(xmpPacket(packet));
      }
      extended.add(type);
    }
    offset = end + (length & 1);
  }
  requireValue(frame && offset === bytes.length);
  requireValue(
    !canvas || (canvas.width === frame.width && canvas.height === frame.height),
  );
  if (canvas) {
    // The VP8X feature flags are the file's own index of its extended
    // chunks (WebP extended format): a flag with no chunk, or a chunk no
    // flag names, is a file decoders and metadata readers read two ways.
    // Alpha is the sharp case: a lossy frame carries it in an ALPH chunk,
    // a lossless frame in its own bitstream, never both.
    requireValue(((featureFlags & 0x20) !== 0) === extended.has("ICCP"));
    requireValue(((featureFlags & 0x08) !== 0) === extended.has("EXIF"));
    requireValue(((featureFlags & 0x04) !== 0) === extended.has("XMP "));
    requireValue(
      lossless
        ? !extended.has("ALPH") &&
            ((featureFlags & 0x10) !== 0) === losslessAlpha
        : ((featureFlags & 0x10) !== 0) === extended.has("ALPH"),
    );
  } else {
    // Without a VP8X chunk this is the simple format, which holds the
    // frame chunk alone; extended chunks have no flags to declare them.
    requireValue(extended.size === 0);
  }
  return { mime_type: "image/webp", ...frame };
}

interface Box {
  type: string;
  start: number;
  data: number;
  end: number;
}

/** AAC-LC sampling rates by AudioSpecificConfig index (ISO 14496-3), 0 to 12.
 * Indexes 13 and 14 are reserved and 15 an explicit rate; none is read. */
const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000,
  11025, 8000, 7350,
];

/** The most media an AAC-LC priming trim skips, in samples: ffmpeg's encoder
 * delays 1024 samples, fdk-aac 2048 and Apple's 2112. */
const AAC_PRIMING_SAMPLES = 2112;

/** Deliberately supports progressive, self-contained MP4 with one video track.
 * A single unit-rate composition-delay edit must preserve every sample interval,
 * and on an audio track it may only skip AAC-LC priming, timed in samples.
 * Other edits, fragments, transforms and unbounded tables remain unsupported. */
class Mp4Inspection {
  private readonly view: DataView;
  private boxCount = 0;
  private tableEntries = 0;
  private readonly occupied: { start: number; end: number }[] = [];
  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private u32(at: number) {
    return this.view.getUint32(at);
  }
  private u64(at: number) {
    const value = this.view.getBigUint64(at);
    requireValue(value <= BigInt(Number.MAX_SAFE_INTEGER));
    return Number(value);
  }
  private boxes(start: number, end: number): Box[] {
    const result: Box[] = [];
    while (start < end) {
      requireValue(++this.boxCount <= 4096 && end - start >= 8);
      const shortSize = this.u32(start);
      let header = 8;
      let size = shortSize;
      if (shortSize === 1) {
        requireValue(end - start >= 16);
        header = 16;
        size = this.u64(start + 8);
      } else if (shortSize === 0) size = end - start;
      requireValue(size >= header && size <= end - start);
      result.push({
        type: ascii(this.bytes, start + 4, 4),
        start,
        data: start + header,
        end: start + size,
      });
      start += size;
    }
    requireValue(start === end);
    return result;
  }
  private one(boxes: Box[], type: string) {
    const selected = boxes.filter((box) => box.type === type);
    requireValue(selected.length === 1);
    return selected[0];
  }
  private full(box: Box, minimum: number, versions = [0]) {
    requireValue(
      box.end - box.data >= minimum && versions.includes(this.bytes[box.data]),
    );
    return this.bytes[box.data];
  }
  private time(box: Box, movie: boolean) {
    const version = this.full(box, 4, [0, 1]);
    this.full(box, version === 0 ? (movie ? 100 : 24) : movie ? 112 : 36, [
      version,
    ]);
    const timescale = this.u32(box.data + (version === 0 ? 12 : 20));
    const ticks =
      version === 0 ? this.u32(box.data + 16) : this.u64(box.data + 24);
    requireValue(timescale > 0 && ticks > 0 && ticks !== 0xffffffff);
    return { timescale, ticks };
  }
  /** The mvhd record past its timescale and duration (ISO/IEC 14496-12):
   * flags, the reserved fields and the six pre_defined words are defined
   * as 0, the record is exactly 100 bytes (112 in version 1), the
   * preferred rate plays the movie so it is positive, the preferred
   * volume is not negative, and the matrix transforms the whole movie,
   * so only identity measures. next_track_ID is returned for the caller
   * to check against the track_IDs in use. */
  private movieHeader(box: Box) {
    const { timescale, ticks } = this.time(box, true);
    const version = this.bytes[box.data];
    const at = box.data + (version === 0 ? 20 : 32);
    const identityMatrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
    requireValue(
      box.end - box.data === (version === 0 ? 100 : 112) &&
        (this.u32(box.data) & 0xffffff) === 0 &&
        this.view.getInt32(at) > 0 &&
        this.view.getInt16(at + 4) >= 0 &&
        this.view.getUint16(at + 6) === 0 &&
        this.u32(at + 8) === 0 &&
        this.u32(at + 12) === 0 &&
        [0, 1, 2, 3, 4, 5].every((i) => this.u32(at + 52 + i * 4) === 0),
    );
    requireValue(
      identityMatrix.every((value, i) => this.u32(at + 16 + i * 4) === value),
      "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
      415,
    );
    return { timescale, ticks, nextTrackId: this.u32(at + 76) };
  }
  private table(box: Box, entrySize: number) {
    this.full(box, 8);
    // ISO/IEC 14496-12 defines no flags for the sample tables (stts,
    // ctts, stsc, stco, co64): the flag bytes are reserved and 0, so a
    // table claiming undefined flag semantics does not read.
    requireValue((this.u32(box.data) & 0xffffff) === 0);
    const count = this.u32(box.data + 4);
    this.tableEntries += count;
    requireValue(
      this.tableEntries <= 200_000 &&
        box.end - box.data === 8 + count * entrySize,
    );
    return count;
  }
  /** One ISO 14496-1 descriptor at `at`: a one-byte tag, then a size of
   * up to four 7-bit groups, most significant first, each but the last
   * flagged 0x80. Undefined when it does not fit before `end`. */
  private descriptor(at: number, end: number) {
    if (at + 2 > end) return undefined;
    const tag = this.bytes[at++];
    let size = 0;
    let group = 0x80;
    for (let i = 0; i < 4 && group & 0x80; i++) {
      if (at >= end) return undefined;
      group = this.bytes[at++];
      size = (size << 7) | (group & 0x7f);
    }
    if (group & 0x80) return undefined;
    const start = at;
    return start + size <= end ? { tag, start, end: start + size } : undefined;
  }
  /** Decoded samples per AAC-LC frame, when media ticks use the codec's
   * sampling rate. Both values come from the entry's AudioSpecificConfig. */
  private aacFrameSamples(entry: Box, timescale: number) {
    if (entry.type !== "mp4a" || entry.end - entry.data < 28) return undefined;
    const configs = this.boxes(entry.data + 28, entry.end).filter(
      (box) => box.type === "esds",
    );
    if (configs.length !== 1) return undefined;
    const config = configs[0];
    if (config.end - config.data < 4 || this.u32(config.data) !== 0)
      return undefined;
    const stream = this.descriptor(config.data + 4, config.end);
    // The ES_Descriptor's flags byte follows its 2-byte ID; a URL flag would
    // add a string with no set length.
    if (stream?.tag !== 0x03 || stream.end - stream.start < 3) return undefined;
    const flags = this.bytes[stream.start + 2];
    if (flags & 0x40) return undefined;
    const decoder = this.descriptor(
      stream.start + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0),
      stream.end,
    );
    // objectTypeIndication 0x40 is MPEG-4 Audio; its 13 fixed bytes precede
    // the DecoderSpecificInfo, whose first five bits are the audio object type
    // and next four the sampling rate index.
    if (decoder?.tag !== 0x04 || this.bytes[decoder.start] !== 0x40)
      return undefined;
    const specific = this.descriptor(decoder.start + 13, decoder.end);
    if (
      specific?.tag !== 0x05 ||
      specific.end - specific.start < 2 ||
      this.bytes[specific.start] >> 3 !== 2
    )
      return undefined;
    const configByte = this.bytes[specific.start + 1];
    const rateIndex =
      ((this.bytes[specific.start] & 0x07) << 1) | (configByte >> 7);
    if (AAC_SAMPLE_RATES[rateIndex] !== timescale) return undefined;
    return configByte & 0x04 ? 960 : 1024; // GASpecificConfig.frameLengthFlag
  }
  /** Sample groups (ISO/IEC 14496-12 `sgpd`/`sbgp`): descriptions of a
   * grouping type, and the runs of samples belonging to each. ffmpeg writes
   * a `roll` pair into every AAC and Opus track, and a player seeking into
   * such a track pre-rolls the decoder by the roll distance, so a run that
   * does not cover the track or names a description that is not there
   * breaks playback even though every sample table reads. One box of each
   * kind per grouping type; descriptions tile their box, runs tile the
   * track's samples, and index 0 is the one run that needs no description. */
  private sampleGroups(stbl: Box[], samples: number) {
    const descriptions = new Map<string, number>();
    for (const box of stbl.filter((box) => box.type === "sgpd")) {
      const version = this.full(box, 16, [1, 2]);
      requireValue((this.u32(box.data) & 0xffffff) === 0);
      this.full(box, version === 2 ? 20 : 16, [version]);
      const groupingType = ascii(this.bytes, box.data + 4, 4);
      requireValue(!descriptions.has(groupingType));
      const defaultLength = this.u32(box.data + 8);
      const countAt = box.data + (version === 2 ? 16 : 12);
      const count = this.u32(countAt);
      this.tableEntries += count;
      requireValue(this.tableEntries <= 200_000);
      if (version === 2)
        requireValue(this.u32(box.data + 12) <= count);
      let at = countAt + 4;
      for (let i = 0; i < count; i++) {
        let length = defaultLength;
        if (!length) {
          requireValue(at + 4 <= box.end);
          length = this.u32(at);
          at += 4;
        }
        requireValue(length > 0 && at + length <= box.end);
        // A `roll`/`prol` description is one signed roll distance; zero
        // names no sample to pre-roll from, so it describes nothing.
        if (groupingType === "roll" || groupingType === "prol")
          requireValue(
            length === 2 && this.view.getInt16(at) !== 0,
          );
        at += length;
      }
      requireValue(at === box.end);
      descriptions.set(groupingType, count);
    }
    const grouped = new Set<string>();
    for (const box of stbl.filter((box) => box.type === "sbgp")) {
      const version = this.full(box, 12, [0, 1]);
      requireValue((this.u32(box.data) & 0xffffff) === 0);
      const groupingType = ascii(this.bytes, box.data + 4, 4);
      requireValue(!grouped.has(groupingType));
      grouped.add(groupingType);
      this.full(box, version === 1 ? 16 : 12, [version]);
      const header = version === 1 ? 16 : 12;
      const count = this.u32(box.data + header - 4);
      this.tableEntries += count;
      requireValue(
        this.tableEntries <= 200_000 &&
          box.end - box.data === header + count * 8,
      );
      let covered = 0;
      for (let i = 0; i < count; i++) {
        const at = box.data + header + i * 8;
        const run = this.u32(at);
        requireValue(
          run > 0 &&
            this.u32(at + 4) <= (descriptions.get(groupingType) ?? 0),
        );
        covered += run;
        requireValue(covered <= samples);
      }
      requireValue(covered === samples);
    }
  }
  /** A sample entry may carry one `btrt` bit-rate box (ISO/IEC 14496-12):
   * bufferSizeDB, the maximum rate in any one-second window, and the
   * average rate over the whole presentation. ffmpeg writes it in both
   * the video and audio entries, with a zero average where it does not
   * know one. A box that does not tile its three fields, a second one
   * beside it, or an average above the stated maximum is a record no
   * reader can trust, however well the sample tables tile. */
  private bitrate(boxes: Box[]) {
    const rates = boxes.filter((box) => box.type === "btrt");
    requireValue(rates.length <= 1);
    if (rates.length === 1) {
      const rate = rates[0];
      requireValue(
        rate.end - rate.data === 12 &&
          (this.u32(rate.data + 4) === 0 ||
            this.u32(rate.data + 8) <= this.u32(rate.data + 4)),
      );
    }
  }
  /** The Apple Lossless configuration record: an alac entry carries one
   * `alac` box, a reserved word then the fixed 24-byte
   * ALACSpecificConfig. It reads as frames of at least one sample, a
   * compatible version of 0, a bit depth the codec codes (16, 20, 24 or
   * 32) agreeing with the sample entry, one to eight channels agreeing
   * with the sample entry, and a nonzero sample rate. The pb/mb/kb tuning bytes and max run are
   * unused should-values (ffmpeg writes a max run of 0), and a max frame
   * size or average bit rate of 0 means unknown, so none of those is
   * second-guessed; the entry's legacy sample-rate field is capped at
   * 48 kHz, so it is not compared with the config's real rate. */
  private alacConfig(children: Box[], entry: Box, recordVersion: number) {
    const config = this.one(children, "alac");
    requireValue(
      config.end - config.data === 28 && this.u32(config.data) === 0,
    );
    const at = config.data + 4;
    const channels = this.bytes[at + 9];
    const entryChannels =
      recordVersion === 2
        ? this.u32(entry.data + 40)
        : this.view.getUint16(entry.data + 16);
    // ffmpeg writes the config's depth into the entry's sample-size
    // field, and into the version-2 record's bits-per-channel field.
    const entryBits =
      recordVersion === 2
        ? this.u32(entry.data + 48)
        : this.view.getUint16(entry.data + 18);
    requireValue(
      this.u32(at) > 0 &&
        this.bytes[at + 4] === 0 &&
        [16, 20, 24, 32].includes(this.bytes[at + 5]) &&
        this.bytes[at + 5] === entryBits &&
        channels >= 1 &&
        channels <= 8 &&
        channels === entryChannels &&
        this.u32(at + 20) > 0,
    );
  }
  /** The FLAC configuration record (FLAC in ISO BMFF): an fLaC entry
   * carries one `dfLa` box, a version/flags word then the FLAC metadata
   * blocks. Each block is a last-block flag and 7-bit type, a 24-bit
   * length, and that many bytes; the blocks tile the box, the flag set
   * only on the final one. STREAMINFO (type 0, a fixed 34 bytes) comes
   * first and only there, type 127 is invalid, and STREAMINFO reads:
   * block sizes from 16 up with max at least min, frame sizes in order
   * where both are known (0 is unknown), a sample rate a frame header
   * can say (1 to 655350 Hz; 0 is invalid), and 4 to 32 bits per
   * sample, stored less one. */
  private flacConfig(children: Box[]) {
    const config = this.one(children, "dfLa");
    requireValue(
      config.end - config.data >= 8 && this.u32(config.data) === 0,
    );
    let at = config.data + 4;
    let first = true;
    for (;;) {
      requireValue(at + 4 <= config.end);
      const header = this.bytes[at];
      const type = header & 0x7f;
      const length =
        (this.bytes[at + 1] << 16) |
        (this.bytes[at + 2] << 8) |
        this.bytes[at + 3];
      const start = at + 4;
      requireValue(start + length <= config.end && type !== 127);
      if (first) {
        requireValue(type === 0 && length === 34);
        const minBlock = this.view.getUint16(start);
        const maxBlock = this.view.getUint16(start + 2);
        const minFrame =
          (this.bytes[start + 4] << 16) |
          (this.bytes[start + 5] << 8) |
          this.bytes[start + 6];
        const maxFrame =
          (this.bytes[start + 7] << 16) |
          (this.bytes[start + 8] << 8) |
          this.bytes[start + 9];
        const rate =
          (this.bytes[start + 10] << 12) |
          (this.bytes[start + 11] << 4) |
          (this.bytes[start + 12] >> 4);
        const bitsPerSample =
          (((this.bytes[start + 12] & 0x01) << 4) |
            (this.bytes[start + 13] >> 4)) +
          1;
        requireValue(
          minBlock >= 16 &&
            maxBlock >= minBlock &&
            (minFrame === 0 || maxFrame === 0 || maxFrame >= minFrame) &&
            rate >= 1 &&
            rate <= 655350 &&
            bitsPerSample >= 4,
        );
      } else requireValue(type !== 0);
      first = false;
      at = start + length;
      if (header & 0x80) break;
      requireValue(at < config.end);
    }
    requireValue(at === config.end);
  }
  /** The AC-3/E-AC-3 configuration record (ETSI TS 102 366 Annex F):
   * an ac-3 entry carries one `dac3` of three bytes (fscod, bsid, bsmod,
   * acmod, lfeon, bit_rate_code, five reserved bits), and an ec-3 entry
   * one `dec3` (data_rate and num_ind_sub, then a three-byte record per
   * independent substream, four where dependent substreams add their
   * chan_loc). fscod 3 is the reserved sample-rate code, bit_rate_code
   * runs to 18 (640 kbit/s), and every reserved bit is 0. */
  private ac3Config(entry: Box, children: Box[]) {
    const config = this.one(children, entry.type === "ac-3" ? "dac3" : "dec3");
    const at = config.data;
    const length = config.end - at;
    if (entry.type === "ac-3") {
      requireValue(
        length === 3 &&
          this.bytes[at] >> 6 !== 3 &&
          (((this.bytes[at + 1] & 0x03) << 3) | (this.bytes[at + 2] >> 5)) <=
            18 &&
          (this.bytes[at + 2] & 0x1f) === 0,
      );
      return;
    }
    requireValue(length >= 2);
    const independent = (this.view.getUint16(at) & 0x07) + 1;
    let offset = 2;
    for (let i = 0; i < independent; i++) {
      requireValue(offset + 3 <= length);
      const [first, , third] = this.bytes.subarray(at + offset, at + offset + 3);
      const dependent = (third >> 1) & 0x0f;
      requireValue(
        first >> 6 !== 3 && (first & 0x01) === 0 && third >> 5 === 0,
      );
      if (dependent === 0) {
        requireValue((third & 0x01) === 0);
        offset += 3;
      } else offset += 4; // the chan_loc byte follows
    }
    // Dolby Atmos content (ETSI TS 103 420) adds two bytes after the
    // substreams: seven reserved bits, the type-A extension flag, then a
    // complexity index from 1 to 16. ffmpeg writes them only when the
    // flag is set.
    if (length - offset === 2) {
      const complexity = this.bytes[at + offset + 1];
      requireValue(
        this.bytes[at + offset] === 1 && complexity >= 1 && complexity <= 16,
      );
      offset += 2;
    }
    requireValue(offset === length);
  }
  /** An Opus sample entry (Opus in ISOBMFF) carries exactly one `dOps`
   * box, the decoder's whole initialization: version, output channels,
   * pre-skip, input rate, gain and the channel mapping family, with a
   * stream/coupled count and one mapping byte per output channel for a
   * nonzero family. ffmpeg writes it beside a `btrt` in every Opus track
   * it muxes. The entry record itself is fixed too: 16-bit samples at
   * 48000<<16, and a channel count naming the decoded channels (the
   * streams plus the coupled ones, which for the mono/stereo family 0
   * is the output count). A record that does not read leaves a player
   * with audio it cannot open, however well the sample tables tile. */
  private opus(entry: Box, children: Box[]) {
    requireValue(
      this.view.getUint16(entry.data + 18) === 16 &&
        this.u32(entry.data + 24) === 48000 * 65536,
    );
    const config = this.one(children, "dOps");
    requireValue(config.end - config.data >= 11);
    const channels = this.bytes[config.data + 1];
    const family = this.bytes[config.data + 10];
    requireValue(this.bytes[config.data] === 0 && channels > 0);
    let decoded = channels;
    if (family === 0) {
      // Family 0 is the mono/stereo layout and carries no mapping table.
      requireValue(channels <= 2 && config.end - config.data === 11);
    } else {
      // Families 1 (Vorbis layout), 2 (Ambisonics, RFC 8486) and 255 (no
      // layout implied) carry the table. Family 3 describes its channels
      // with a demixing matrix instead, which is not read here; every
      // other family is reserved.
      requireValue(
        family !== 3,
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
      requireValue(
        (family === 1 || family === 2 || family === 255) &&
          config.end - config.data === 13 + channels,
      );
      // Family 2 holds a full Ambisonic order, (n + 1) squared channels
      // up to order 14, alone or with one non-diegetic stereo pair.
      if (family === 2) {
        const order = Math.floor(Math.sqrt(channels));
        const extra = channels - order * order;
        requireValue(order <= 15 && (extra === 0 || extra === 2));
      }
      // The Vorbis layout family 1 names is defined for at most 8 output
      // channels; more have no layout a decoder can open.
      requireValue(family !== 1 || channels <= 8);
      const streams = this.bytes[config.data + 11];
      const coupled = this.bytes[config.data + 12];
      requireValue(streams > 0 && coupled <= streams);
      // A mapping byte names a decoded channel and 255 names silence, so
      // the streams plus the coupled ones cannot pass 255.
      requireValue(streams + coupled <= 255);
      decoded = streams + coupled;
      for (let i = 0; i < channels; i++) {
        const mapped = this.bytes[config.data + 13 + i];
        requireValue(mapped < decoded || mapped === 255);
      }
    }
    requireValue(this.view.getUint16(entry.data + 16) === decoded);
  }
  /** An `mp4a` entry keeps its decoder configuration in an `esds`
   * (ISO 14496-14): one ES_Descriptor holding a DecoderConfigDescriptor
   * for an audio stream, then an optional SLConfigDescriptor. A priming
   * trim already reads that configuration strictly as AAC-LC above; a
   * track whose edit delays nothing was measured without reading it at
   * all, so an entry with no `esds`, a duplicated or unreadable one, or
   * one describing a visual stream measured as valid audio no decoder
   * can start. Other audio entries keep their own configuration boxes
   * and are not read here. */
  private mp4aConfig(children: Box[]) {
    const config = this.one(children, "esds");
    requireValue(config.end - config.data >= 4 && this.u32(config.data) === 0);
    const stream = this.descriptor(config.data + 4, config.end);
    requireValue(
      stream?.tag === 0x03 &&
        stream.end === config.end &&
        stream.end - stream.start >= 3,
    );
    const flags = this.bytes[stream!.start + 2];
    // A URL flag would name a stream outside this self-contained file,
    // with a string of no set length.
    requireValue((flags & 0x40) === 0);
    const decoder = this.descriptor(
      stream!.start + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0),
      stream!.end,
    );
    // The object types an `mp4a` entry carries (MP4RA): MPEG-4 and
    // MPEG-2 AAC, MPEG-1/2 audio, AC-3/E-AC-3/AC-4, DTS, Opus, Vorbis.
    // Stream type 5 is audio; the byte's last bit is reserved as 1.
    const objectType = decoder ? this.bytes[decoder.start] : 0;
    requireValue(
      decoder?.tag === 0x04 &&
        decoder.end - decoder.start >= 13 &&
        [
          0x40, 0x66, 0x67, 0x68, 0x69, 0x6b, 0xa5, 0xa6, 0xa9, 0xaa, 0xab,
          0xac, 0xad, 0xae, 0xaf, 0xdd,
        ].includes(objectType) &&
        this.bytes[decoder.start + 1] >> 2 === 5 &&
        (this.bytes[decoder.start + 1] & 0x01) === 1,
    );
    let specific: ReturnType<Mp4Inspection["descriptor"]>;
    if (decoder!.end - decoder!.start > 13) {
      // The 13 fixed bytes precede the DecoderSpecificInfo. It tiles the
      // rest of the DecoderConfigDescriptor, apart from an
      // SLConfigDescriptor some muxers (Android's) nest inside it instead
      // of beside it in the ES_Descriptor; both placements read the same.
      const inner = this.descriptor(decoder!.start + 13, decoder!.end);
      if (inner?.tag === 0x05) {
        specific = inner;
        if (specific.end < decoder!.end) {
          const sync = this.descriptor(specific.end, decoder!.end);
          requireValue(
            sync?.tag === 0x06 &&
              sync.end === decoder!.end &&
              sync.end - sync.start >= 1,
          );
        }
      } else {
        requireValue(
          inner?.tag === 0x06 &&
            inner.end === decoder!.end &&
            inner.end - inner.start >= 1,
        );
      }
      if (objectType === 0x40) {
        requireValue(specific !== undefined);
        // MPEG-4 Audio starts from its AudioSpecificConfig: a 5-bit audio
        // object type (never the null type 0), a 6-bit extension when that
        // type is the 31 escape, then a sampling index that is not
        // reserved; index 15 spells the rate out in 24 bits. The channel
        // configuration after the index must fit too, so a plain config
        // needs two bytes (five with an explicit rate) and an escaped one
        // three (six). Reading the index at a fixed bit offset would
        // judge the escape's extension instead and refuse valid configs
        // or accept reserved indexes hiding behind it.
        const length = specific!.end - specific!.start;
        const bits = (at: number, width: number) => {
          let value = 0;
          for (let i = 0; i < width; i++) {
            const bit = at + i;
            value =
              (value << 1) |
              ((this.bytes[specific!.start + (bit >> 3)] >> (7 - (bit & 7))) & 1);
          }
          return value;
        };
        requireValue(length >= 2 && bits(0, 5) !== 0);
        const escaped = bits(0, 5) === 31;
        const indexAt = escaped ? 11 : 5;
        requireValue(length * 8 >= indexAt + 8);
        const rateIndex = bits(indexAt, 4);
        requireValue(
          rateIndex !== 13 &&
            rateIndex !== 14 &&
            length * 8 >= indexAt + 8 + (rateIndex === 15 ? 24 : 0),
        );
      }
    } else {
      // MPEG-4 Audio without an AudioSpecificConfig names nothing a
      // decoder can start; MPEG-1/2 audio defines no specific info.
      requireValue(objectType !== 0x40);
    }
    if (decoder!.end < stream!.end) {
      const sync = this.descriptor(decoder!.end, stream!.end);
      requireValue(
        sync?.tag === 0x06 &&
          sync.end === stream!.end &&
          sync.end - sync.start >= 1,
      );
    }
  }
  private samples(
    stbl: Box[],
    mdhdTicks: number,
    mdats: Box[],
    editStart?: number,
    aacFrameSamples?: number,
    trimmedAudio = false,
    entryType = "",
  ) {
    const stsz = this.one(stbl, "stsz");
    this.full(stsz, 12);
    requireValue((this.u32(stsz.data) & 0xffffff) === 0);
    const sampleSize = this.u32(stsz.data + 4);
    const samples = this.u32(stsz.data + 8);
    this.tableEntries += samples;
    requireValue(
      samples > 0 &&
        this.tableEntries <= 200_000 &&
        stsz.end - stsz.data === 12 + (sampleSize ? 0 : samples * 4),
    );
    // An sdtp box (ISO 14496-12 SampleDependencyTypeBox) carries one
    // dependency byte per sample, in sample order: is_leading,
    // sample_depends_on, sample_is_depended_on and
    // sample_has_redundancy, two bits each. A player reads it to find
    // I pictures and disposable samples, so a table that names fewer
    // or more samples than the track has shifts every later sample's
    // flags onto the wrong sample. The dependency, depended-on and
    // redundancy fields reserve the value 3; 0 (unknown) and every
    // is_leading value read fine, so those are not second-guessed.
    const dependency = stbl.filter((box) => box.type === "sdtp");
    requireValue(dependency.length <= 1);
    if (dependency.length === 1) {
      const sdtp = dependency[0];
      requireValue(
        sdtp.end - sdtp.data === 4 + samples && this.u32(sdtp.data) === 0,
      );
      for (let i = 0; i < samples; i++) {
        const flags = this.bytes[sdtp.data + 4 + i];
        requireValue(
          (flags & 0x30) !== 0x30 &&
            (flags & 0x0c) !== 0x0c &&
            (flags & 0x03) !== 0x03,
        );
      }
    }
    // An stdp box (ISO 14496-12 DegradationPriorityBox) carries one
    // unsigned 16-bit priority per sample, in sample order, and no
    // count of its own: the sample count comes from stsz, so the
    // box's length alone says how many samples it names. A table
    // that names fewer or more samples than the track has shifts
    // every later sample's priority onto the wrong sample when a
    // player decides what to drop under load. Derived
    // specifications define what the values mean, so no priority
    // value is second-guessed.
    const priorities = stbl.filter((box) => box.type === "stdp");
    requireValue(priorities.length <= 1);
    if (priorities.length === 1) {
      const stdp = priorities[0];
      requireValue(
        stdp.end - stdp.data === 4 + samples * 2 && this.u32(stdp.data) === 0,
      );
    }
    // A padb (ISO/IEC 14496-12 PaddingBitsBox) names the padding bits in
    // every sample of the track: version/flags 0, a sample_count, then a
    // reserved bit (0) and a 3-bit pad per sample, two samples to a byte.
    // A table counting other samples, packed bytes that do not tile it,
    // or a set reserved bit does not read as this track's padding. An odd
    // count leaves the final byte's low nibble naming no sample; that
    // nibble must be zero whole, reserved and pad bits alike, rather
    // than carry bits nothing reads.
    const padding = stbl.filter((box) => box.type === "padb");
    requireValue(padding.length <= 1);
    if (padding.length === 1) {
      const padb = padding[0];
      requireValue(
        padb.end - padb.data === 8 + Math.ceil(samples / 2) &&
          this.u32(padb.data) === 0 &&
          this.u32(padb.data + 4) === samples,
      );
      for (let i = 0; i < samples; i++) {
        const packed = this.bytes[padb.data + 8 + (i >> 1)];
        requireValue(((packed >> (i % 2 ? 0 : 4)) & 0x8) === 0);
      }
      if (samples % 2 === 1)
        requireValue(
          (this.bytes[padb.data + 8 + (samples >> 1)] & 0x0f) === 0,
        );
    }
    // A subs (ISO/IEC 14496-12 SubSampleInformationBox) names sub-sample
    // ranges inside samples of the track: version 0 or 1, flags 0, an
    // entry_count, then per entry a sample_delta (the first is the
    // 1-based sample number, later ones the gap to the previous entry),
    // a subsample_count, and per sub-sample its size (u16 in version 0,
    // u32 in version 1), priority, discardable flag and codec-specific
    // parameters. An entry naming no sample of this track, ranges that
    // do not fit inside their sample, or entries that do not tile the
    // box do not read as this track's sub-sample information.
    const subSamples = stbl.filter((box) => box.type === "subs");
    requireValue(subSamples.length <= 1);
    if (subSamples.length === 1) {
      const subs = subSamples[0];
      const version = this.full(subs, 8, [0, 1]);
      requireValue(this.u32(subs.data) === version << 24);
      const entries = this.u32(subs.data + 4);
      this.tableEntries += entries;
      requireValue(this.tableEntries <= 200_000);
      let at = subs.data + 8;
      let sampleNumber = 0;
      for (let i = 0; i < entries; i++) {
        requireValue(at + 6 <= subs.end);
        const delta = this.u32(at);
        const count = this.view.getUint16(at + 4);
        at += 6;
        sampleNumber += delta;
        requireValue(delta > 0 && sampleNumber <= samples);
        this.tableEntries += count;
        requireValue(this.tableEntries <= 200_000);
        const size = sampleSize || this.u32(stsz.data + 8 + sampleNumber * 4);
        let covered = 0;
        for (let j = 0; j < count; j++) {
          const width = version === 1 ? 10 : 8;
          requireValue(at + width <= subs.end);
          const subSize =
            version === 1 ? this.u32(at) : this.view.getUint16(at);
          covered += subSize;
          requireValue(subSize > 0 && covered <= size);
          at += width;
        }
      }
      requireValue(at === subs.end);
    }
    // A stsh (ISO/IEC 14496-12 ShadowSyncSampleBox) maps each shadowed
    // sample to the sync sample that shadows it: version 0, flags 0, an
    // entry_count, then per entry the shadowed and sync sample numbers,
    // both 1-based numbers of samples of this track. An entry naming
    // sample 0, a sample past the end of the track, or a sample as its
    // own shadow does not read as this track's shadow sync table, and
    // neither do entries that do not tile the box.
    const shadowSync = stbl.filter((box) => box.type === "stsh");
    requireValue(shadowSync.length <= 1);
    if (shadowSync.length === 1) {
      const stsh = shadowSync[0];
      const entries = this.table(stsh, 8);
      requireValue(this.u32(stsh.data) === 0);
      for (let i = 0; i < entries; i++) {
        const shadowed = this.u32(stsh.data + 8 + i * 8);
        const sync = this.u32(stsh.data + 12 + i * 8);
        requireValue(
          shadowed >= 1 &&
            shadowed <= samples &&
            sync >= 1 &&
            sync <= samples &&
            sync !== shadowed,
        );
      }
    }
    // A stz2 (ISO/IEC 14496-12 CompactSampleSizeBox) restates the same
    // sample sizes packed at 4, 8 or 16 bits each, after three reserved
    // bytes and the field_size byte. It is the compact alternative to
    // stsz, so a reader may take either table: one that names another
    // sample count, packs at another width, or disagrees with stsz on
    // any size slices the samples two ways and must not measure. The
    // packed entries tile the box exactly, and an odd 4-bit count pads
    // the last byte's low nibble with zero.
    const compact = stbl.filter((box) => box.type === "stz2");
    requireValue(compact.length <= 1);
    if (compact.length === 1) {
      const stz2 = compact[0];
      this.full(stz2, 12);
      const fieldSize = this.bytes[stz2.data + 7];
      requireValue(
        this.u32(stz2.data) === 0 &&
          (this.u32(stz2.data + 4) & 0xffffff00) === 0 &&
          [4, 8, 16].includes(fieldSize) &&
          this.u32(stz2.data + 8) === samples &&
          stz2.end - stz2.data ===
            12 + Math.ceil((samples * fieldSize) / 8),
      );
      for (let i = 0; i < samples; i++) {
        const at = stz2.data + 12 + Math.floor((i * fieldSize) / 8);
        const size =
          fieldSize === 4
            ? i % 2
              ? this.bytes[at] & 0x0f
              : this.bytes[at] >> 4
            : fieldSize === 8
              ? this.bytes[at]
              : this.view.getUint16(at);
        requireValue(
          size === (sampleSize || this.u32(stsz.data + 12 + i * 4)),
        );
      }
      if (fieldSize === 4 && samples % 2)
        requireValue((this.bytes[stz2.end - 1] & 0x0f) === 0);
    }
    // An stps (ISO/IEC 14496-12 PartialSyncSampleBox) lists the samples
    // a reader may decode from on their own even though they may not
    // present correctly: a full box whose entry_count sample_number
    // values are in increasing order. One that is duplicated, carries
    // version/flags, does not tile, is empty, repeats or steps
    // backwards, or names a sample outside the track points a seeking
    // reader at media the track does not have.
    const partialSync = stbl.filter((box) => box.type === "stps");
    requireValue(partialSync.length <= 1);
    if (partialSync.length === 1) {
      const entries = this.table(partialSync[0], 4);
      requireValue(this.u32(partialSync[0].data) === 0 && entries > 0);
      let previous = 0;
      for (let i = 0; i < entries; i++) {
        const sample = this.u32(partialSync[0].data + 8 + i * 4);
        requireValue(sample > previous && sample <= samples);
        previous = sample;
      }
    }
    const stts = this.one(stbl, "stts");
    const timingCount = this.table(stts, 8);
    let countedSamples = 0;
    let ticks = 0;
    const durations: number[] = [];
    for (let i = 0; i < timingCount; i++) {
      const count = this.u32(stts.data + 8 + i * 8);
      const delta = this.u32(stts.data + 12 + i * 8);
      requireValue(count > 0 && delta > 0);
      if (aacFrameSamples !== undefined) {
        // FFmpeg can shorten the last packet to omit encoder padding.
        const lastPacket = i === timingCount - 1 && count === 1;
        requireValue(
          delta === aacFrameSamples || (lastPacket && delta < aacFrameSamples),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
      }
      countedSamples += count;
      ticks += count * delta;
      requireValue(Number.isSafeInteger(ticks));
      if (editStart !== undefined) {
        requireValue(countedSamples <= samples);
        for (let j = 0; j < count; j++) durations.push(delta);
      }
    }
    requireValue(countedSamples === samples && ticks === mdhdTicks);
    const syncTables = stbl.filter((box) => box.type === "stss");
    requireValue(syncTables.length <= 1);
    if (syncTables.length === 1) {
      const entries = this.table(syncTables[0], 4);
      requireValue(entries > 0);
      let previous = 0;
      for (let i = 0; i < entries; i++) {
        const sampleNumber = this.u32(syncTables[0].data + 8 + i * 4);
        requireValue(sampleNumber > previous && sampleNumber <= samples);
        previous = sampleNumber;
      }
    }
    this.sampleGroups(stbl, samples);
    // A saiz (ISO/IEC 14496-12 SampleAuxiliaryInformationSizesBox,
    // version 0) sizes one kind of this track's sample auxiliary
    // information: flags bit 0 adds an aux_info_type and
    // aux_info_type_parameter pair naming that kind, then a one-byte
    // default_sample_info_size, the track's sample_count, and one size
    // byte per sample only when the default size is 0. A box counting
    // samples this track does not have, carrying sizes its default
    // leaves no room for, or repeating a kind another saiz already
    // sizes does not read as this track's saiz.
    const auxKinds = new Set<string>();
    for (const saiz of stbl.filter((box) => box.type === "saiz")) {
      this.full(saiz, 4);
      const flags = this.u32(saiz.data) & 0xffffff;
      requireValue(flags <= 1);
      const at = saiz.data + 4 + (flags ? 8 : 0);
      requireValue(saiz.end - at >= 5);
      const kind = flags
        ? `${this.u32(saiz.data + 4)}/${this.u32(saiz.data + 8)}`
        : "";
      requireValue(!auxKinds.has(kind));
      auxKinds.add(kind);
      const defaultSize = this.bytes[at];
      requireValue(
        this.u32(at + 1) === samples &&
          saiz.end - at === 5 + (defaultSize ? 0 : samples),
      );
    }
    // A cslg (ISO/IEC 14496-12 CompositionToDecodeBox) summarises this
    // track's composition timeline: flags 0, then five signed fields,
    // 32-bit in version 0 and 64-bit in version 1 (which names
    // composition times past the signed 32-bit range, as a short track
    // on a gigahertz timescale has). The fields are the shift, the
    // smallest and largest composition offset in the ctts (every offset
    // is 0 when there is no ctts), the smallest computed composition
    // time of any sample, and the largest such time plus that sample's
    // composition duration, or 0 when that end is unknown. The shift is
    // not added to those times: it is a value which, if added to the
    // composition times, would keep every one at or after its decode
    // time, so it only has to clear -least, and the start/end beside a
    // positive shift still name the unshifted timeline. A summary
    // naming offsets or composition times this track does not have, or
    // a shift below that floor, does not read as this track's cslg.
    const composition = stbl.filter((box) => box.type === "cslg");
    requireValue(composition.length <= 1);
    if (composition.length === 1) {
      const cslg = composition[0];
      requireValue(cslg.end - cslg.data >= 4);
      const version = this.bytes[cslg.data];
      requireValue(
        (version === 0 || version === 1) &&
          (this.u32(cslg.data) & 0x00ffffff) === 0 &&
          cslg.end - cslg.data === 4 + (version === 0 ? 20 : 40),
      );
      const field = (index: number) =>
        version === 0
          ? BigInt(this.view.getInt32(cslg.data + 4 + index * 4))
          : this.view.getBigInt64(cslg.data + 4 + index * 8);
      const [shift, least, greatest, start, end] = [0, 1, 2, 3, 4].map(field);
      requireValue(least <= greatest && shift + least >= 0n);
      const offsets = stbl.filter((box) => box.type === "ctts");
      requireValue(offsets.length <= 1);
      let leastOffset = 0;
      let greatestOffset = 0;
      let firstComposition = 0;
      if (offsets.length === 1) {
        const ctts = offsets[0];
        requireValue(
          ctts.end - ctts.data >= 8 &&
            this.u32(ctts.data) === 0 &&
            ctts.end - ctts.data === 8 + this.u32(ctts.data + 4) * 8,
        );
        const entries = this.u32(ctts.data + 4);
        leastOffset = Infinity;
        greatestOffset = -Infinity;
        firstComposition = Infinity;
        let decode = 0;
        let timing = 0;
        let timed = 0;
        let covered = 0;
        for (let i = 0; i < entries; i++) {
          const count = this.u32(ctts.data + 8 + i * 8);
          const offset = this.u32(ctts.data + 12 + i * 8);
          requireValue(count > 0 && covered + count <= samples);
          leastOffset = Math.min(leastOffset, offset);
          greatestOffset = Math.max(greatestOffset, offset);
          for (let j = 0; j < count; j++) {
            while (timed === this.u32(stts.data + 8 + timing * 8)) {
              timing++;
              timed = 0;
            }
            const compositionTime = decode + offset;
            requireValue(Number.isSafeInteger(compositionTime));
            firstComposition = Math.min(firstComposition, compositionTime);
            decode += this.u32(stts.data + 12 + timing * 8);
            timed++;
          }
          covered += count;
          requireValue(covered <= samples);
        }
        requireValue(covered === samples);
      }
      // A known end is exact: the composition timeline this inspector
      // tiles below runs from the first composition time for the
      // track's mdhd ticks, so the last composing sample's composition
      // duration ends it at start + ticks. An end merely past the last
      // composition time names an end this track does not have.
      requireValue(Number.isSafeInteger(firstComposition + ticks));
      requireValue(
        least === BigInt(leastOffset) &&
          greatest === BigInt(greatestOffset) &&
          start === BigInt(firstComposition) &&
          (end === 0n || end === BigInt(firstComposition + ticks)),
      );
    }
    if (editStart !== undefined && !stbl.some((box) => box.type === "ctts")) {
      // ffmpeg writes a unit-rate edit list for video even without a B-frame
      // delay (`-bf 0`, baseline, zerolatency, ultrafast, mpeg4): its media time
      // is 0 and the file has no ctts box. Such an edit delays nothing. Each
      // sample presents as it decodes, and the timing loop above has shown those
      // decode intervals run exactly from 0 to mdhdTicks, which is the whole
      // edit. Any other start would skip leading media that nothing offsets.
      requireValue(editStart === 0);
    } else if (editStart !== undefined) {
      const ctts = this.one(stbl, "ctts");
      const entries = this.table(ctts, 8);
      requireValue(this.u32(ctts.data) === 0 && entries > 0);
      const presentation: number[] = [];
      let sample = 0,
        decode = 0;
      for (let i = 0; i < entries; i++) {
        const count = this.u32(ctts.data + 8 + i * 8);
        const offset = this.u32(ctts.data + 12 + i * 8);
        requireValue(count > 0 && sample + count <= samples);
        for (let j = 0; j < count; j++) {
          const start = decode + offset;
          requireValue(Number.isSafeInteger(start));
          presentation.push(start);
          decode += durations[sample++];
        }
      }
      requireValue(sample === samples);
      // A sample presents from its composition time until the next one in
      // presentation order. Its own stts delta is a decode-order step: with
      // B-frames that step belongs to another presentation slot whenever the
      // steps are uneven (29.97 fps on a 600 clock, or a held frame in
      // variable frame rate). So tile the sorted composition times from the
      // edit start to its end, and require the slots to use exactly the
      // stts durations, in any order.
      presentation.sort((a, b) => a - b);
      const end = editStart + mdhdTicks;
      requireValue(Number.isSafeInteger(end) && presentation[0] === editStart);
      const slots = presentation.map((start, i) =>
        (i + 1 < presentation.length ? presentation[i + 1] : end) - start,
      );
      const steps = [...durations].sort((a, b) => a - b);
      slots.sort((a, b) => a - b);
      requireValue(slots.every((slot, i) => slot === steps[i]));
    }
    if (trimmedAudio) {
      // A trimmed AAC track presents its samples as they decode: the edit
      // only skips priming, so a composition offset would move audio outside
      // the measured duration. ffmpeg writes no ctts for AAC; refuse any
      // nonzero offset rather than silently ignore it. All-zero offsets
      // change nothing, so they still measure.
      const cttsBoxes = stbl.filter((box) => box.type === "ctts");
      requireValue(cttsBoxes.length <= 1);
      if (cttsBoxes.length === 1) {
        const ctts = cttsBoxes[0];
        const entries = this.table(ctts, 8);
        requireValue(this.u32(ctts.data) === 0 && entries > 0);
        // Like the video branch above, the counts must tile exactly every
        // sample: a table claiming 1 of 88 samples, none of them, or 200 of
        // them is not a composition table for this track. Offsets alone say
        // nothing about coverage.
        let covered = 0;
        for (let i = 0; i < entries; i++) {
          const count = this.u32(ctts.data + 8 + i * 8);
          requireValue(count > 0 && this.u32(ctts.data + 12 + i * 8) === 0);
          covered += count;
          requireValue(covered <= samples);
        }
        requireValue(covered === samples);
      }
    }
    const offsets = stbl.filter((box) => ["stco", "co64"].includes(box.type));
    requireValue(offsets.length === 1);
    const offsetBox = offsets[0];
    const wide = offsetBox.type === "co64";
    const chunks = this.table(offsetBox, wide ? 8 : 4);
    const stsc = this.one(stbl, "stsc");
    const mappings = this.table(stsc, 12);
    requireValue(chunks > 0 && mappings > 0);
    // A saio (ISO/IEC 14496-12 SampleAuxiliaryInformationOffsetsBox)
    // names where a stream of sample auxiliary information sits: version
    // 0 or 1, flags bit 0 saying aux_info_type and its parameter follow
    // (without them the stream is the implied one: the sample entry
    // type at parameter 0), then entry_count
    // absolute offsets, u32 in version 0 and u64 in version 1. In the
    // sample table entry_count is one (every chunk's information
    // contiguous) or the chunk count, at most one box names a given
    // stream, and an offset at or past the end of the file names
    // information that is not there. Where inside the file it sits is not
    // second-guessed: encrypted tracks point it at their senc data.
    const streams = new Set<string>();
    for (const saio of stbl.filter((box) => box.type === "saio")) {
      const version = this.full(saio, 8, [0, 1]);
      const flags = this.u32(saio.data) & 0xffffff;
      requireValue(flags <= 1);
      const named = flags === 1;
      requireValue(!named || saio.end - saio.data >= 16);
      const stream = named
        ? `${ascii(this.bytes, saio.data + 4, 4)}:${this.u32(saio.data + 8)}`
        : `${entryType}:0`;
      requireValue(!streams.has(stream));
      streams.add(stream);
      const entriesAt = saio.data + (named ? 12 : 4);
      const entries = this.u32(entriesAt);
      this.tableEntries += entries;
      requireValue(
        this.tableEntries <= 200_000 &&
          (entries === 1 || entries === chunks) &&
          saio.end - entriesAt - 4 === entries * (version === 1 ? 8 : 4),
      );
      for (let i = 0; i < entries; i++) {
        const at = entriesAt + 4 + i * (version === 1 ? 8 : 4);
        const offset = version === 1 ? this.u64(at) : this.u32(at);
        requireValue(offset < this.bytes.length);
      }
    }
    const map: { first: number; count: number }[] = [];
    for (let i = 0; i < mappings; i++) {
      const at = stsc.data + 8 + i * 12;
      const first = this.u32(at);
      const count = this.u32(at + 4);
      requireValue(
        first <= chunks &&
          (i === 0 ? first === 1 : first > map[i - 1].first) &&
          count > 0 &&
          count <= samples &&
          this.u32(at + 8) === 1,
      );
      map.push({ first, count });
    }
    let sample = 0;
    let mapping = 0;
    for (let chunk = 1; chunk <= chunks; chunk++) {
      if (mapping + 1 < map.length && chunk === map[mapping + 1].first)
        mapping++;
      const count = map[mapping].count;
      requireValue(sample + count <= samples);
      let size = 0;
      for (let i = 0; i < count; i++) {
        const length = sampleSize || this.u32(stsz.data + 12 + sample * 4);
        requireValue(length > 0);
        size += length;
        sample++;
      }
      const at = offsetBox.data + 8 + (chunk - 1) * (wide ? 8 : 4);
      const start = wide ? this.u64(at) : this.u32(at);
      const end = start + size;
      requireValue(
        Number.isSafeInteger(end) &&
          mdats.some((mdat) => start >= mdat.data && end <= mdat.end),
      );
      this.occupied.push({ start, end });
    }
    requireValue(sample === samples);
  }
  /** A track reference box names, by reference type, the tracks this track
   * refers to: one box per type, each payload an array of track_IDs. A
   * duplicated tref or reference type leaves a reader two lists to pick
   * from, and a payload that is not whole, distinct, nonzero track_IDs
   * names no track a reader can follow. The references themselves are not
   * resolved here; an unknown reference type is read the same way. */
  private trackReferences(children: Box[]) {
    const references = children.filter((box) => box.type === "tref");
    requireValue(references.length <= 1);
    if (!references.length) return;
    const types = new Set<string>();
    for (const reference of this.boxes(references[0].data, references[0].end)) {
      requireValue(!types.has(reference.type));
      types.add(reference.type);
      const payload = reference.end - reference.data;
      requireValue(payload > 0 && payload % 4 === 0);
      const trackIds = new Set<number>();
      for (let at = reference.data; at < reference.end; at += 4) {
        const trackId = this.u32(at);
        requireValue(trackId > 0 && !trackIds.has(trackId));
        trackIds.add(trackId);
      }
    }
  }
  // A meta (ISO/IEC 14496-12 MetaBox) is zero or one at each of file,
  // moov, trak, mdia, minf and stbl level: a full box whose contained boxes tile it
  // exactly, and which is required to contain an hdlr declaring the
  // format of the metadata it carries. A reader honouring that
  // metadata can only use a meta that reads that way, so a second
  // meta at one level, version/flags, children that trail or overrun
  // the box, or a missing, duplicated or truncated handler names no
  // format it could read the rest by.
  private meta(boxes: Box[]) {
    const metas = boxes.filter((box) => box.type === "meta");
    requireValue(metas.length <= 1);
    if (metas.length === 0) return;
    const meta = metas[0];
    this.full(meta, 4);
    requireValue(this.u32(meta.data) === 0);
    const handler = this.one(this.boxes(meta.data + 4, meta.end), "hdlr");
    this.full(handler, 24);
    // The handler type names the metadata format, between the zero
    // pre-defined word and the three zero reserved words; a zero or
    // non-printable type names no format a reader could read by.
    requireValue(
      this.u32(handler.data) === 0 &&
        this.u32(handler.data + 4) === 0 &&
        /^[\x20-\x7e]{4}$/.test(ascii(this.bytes, handler.data + 8, 4)) &&
        this.u32(handler.data + 12) === 0 &&
        this.u32(handler.data + 16) === 0 &&
        this.u32(handler.data + 20) === 0,
    );
  }
  // A sidx (ISO/IEC 14496-12 SegmentIndexBox) is zero or more at file
  // level: a full box, version 0 or 1 with flags zero, naming the
  // reference stream and its timescale, then the earliest
  // presentation time and first offset (32-bit in version 0, 64-bit
  // in version 1), a zero reserved halfword, and reference_count
  // twelve-byte references, each a reference_type bit with a 31-bit
  // referenced_size, a subsegment_duration, and the SAP word. A
  // reader seeking by that index can only use one whose references
  // tile it exactly and each name bytes and a duration, so a
  // reserved word, a zero timescale, or a reference to no bytes for
  // no time seeks nowhere it could read.
  private segmentIndexes(top: Box[]) {
    for (const index of top.filter((box) => box.type === "sidx")) {
      const version = this.full(index, 4, [0, 1]);
      requireValue((this.u32(index.data) & 0xffffff) === 0);
      const header = version === 1 ? 28 : 20;
      this.full(index, header + 4, [version]);
      requireValue(
        this.u32(index.data + 4) > 0 && this.u32(index.data + 8) > 0,
      );
      const at = index.data + header;
      const count = this.view.getUint16(at + 2);
      requireValue(
        this.view.getUint16(at) === 0 &&
          count > 0 &&
          index.end - (at + 4) === count * 12,
      );
      for (let i = 0; i < count; i++) {
        const reference = at + 4 + i * 12;
        requireValue(
          (this.u32(reference) & 0x7fffffff) > 0 &&
            this.u32(reference + 4) > 0,
        );
      }
    }
  }
  // A udta (ISO/IEC 14496-12 UserDataBox) is zero or one in the moov
  // and zero or one in each trak -- QuickTime also puts one in the
  // mdia -- holding a list of boxes that declare user information
  // about the movie or track; ffmpeg writes the movie's metadata as
  // a meta box inside the moov's udta. The list tiles the box,
  // apart from the terminating 32-bit zero QuickTime's list may end
  // with. A second udta at one level, or a list whose boxes do not
  // tile it, leaves a reader honouring that information guessing
  // which list declares it, or reading past the one it picked.
  private userData(boxes: Box[]) {
    const lists = boxes.filter((box) => box.type === "udta");
    requireValue(lists.length <= 1);
    if (lists.length === 0) return;
    const list = lists[0];
    // Read the list as tiling the box first: a child whose own last
    // four bytes are zero is not the terminator. Only when that
    // reading fails and a lone zero word ends the box is it
    // QuickTime's terminator, with the list tiling what precedes it.
    const counted = this.boxCount;
    try {
      this.boxes(list.data, list.end);
    } catch (error) {
      if (list.end - list.data < 4 || this.u32(list.end - 4) !== 0) throw error;
      this.boxCount = counted;
      this.boxes(list.data, list.end - 4);
    }
  }
  inspect(): Measurement {
    const top = this.boxes(0, this.bytes.length);
    requireValue(
      top[0]?.type === "ftyp" && !top.some((box) => box.type === "moof"),
    );
    const ftyp = this.one(top, "ftyp");
    requireValue(ftyp.end - ftyp.data >= 8 && (ftyp.end - ftyp.data) % 4 === 0);
    const brands = [ascii(this.bytes, ftyp.data, 4)];
    for (let at = ftyp.data + 8; at < ftyp.end; at += 4)
      brands.push(ascii(this.bytes, at, 4));
    requireValue(
      [
        "isom",
        "iso2",
        "iso3",
        "iso4",
        "iso5",
        "iso6",
        "mp41",
        "mp42",
        "avc1",
      ].includes(brands[0]) &&
        !brands.some((brand) =>
          /^(avif|avis|mif1|msf1|heic|heix|hevc|hevx)$/.test(brand),
        ),
    );
    // A pdin (ISO/IEC 14496-12 ProgressiveDownloadInfoBox) is zero or
    // one at file level: a full box holding (rate, initial_delay)
    // pairs to the end of the box, the rate in bytes/sec and the
    // delay in milliseconds. A receiving party interpolates a
    // suitable initial delay from the download rate it is
    // experiencing, so a duplicated pdin, version/flags, a payload
    // that is not whole pairs, no pair at all, or a rate that is
    // zero, repeated or slower than the pair before it names no
    // delay a reader could use.
    const progressive = top.filter((box) => box.type === "pdin");
    requireValue(progressive.length <= 1);
    if (progressive.length === 1) {
      const pdin = progressive[0];
      this.full(pdin, 12);
      requireValue(
        this.u32(pdin.data) === 0 && (pdin.end - pdin.data - 4) % 8 === 0,
      );
      let previousRate = 0;
      for (let at = pdin.data + 4; at < pdin.end; at += 8) {
        const rate = this.u32(at);
        requireValue(rate > previousRate);
        previousRate = rate;
      }
    }
    const mdats = top.filter(
      (box) => box.type === "mdat" && box.end > box.data,
    );
    requireValue(mdats.length > 0);
    this.meta(top);
    this.segmentIndexes(top);
    const moov = this.one(top, "moov");
    const movie = this.boxes(moov.data, moov.end);
    this.userData(movie);
    requireValue(!movie.some((box) => box.type === "mvex"));
    // An iods (ISO/IEC 14496-12 InitialObjectDescriptorBox) is zero
    // or one in the moov: a full box holding one ISO/IEC 14496-1
    // InitialObjectDescriptor (tag 0x10), whose body opens with a
    // 10-bit ObjectDescriptorID, a URL flag, an inline profile flag
    // and a reserved nibble of all ones, then names either a
    // length-prefixed URL or the five profile level indications,
    // followed by any further descriptors. A reader honouring the
    // declared profiles can only use a descriptor that tiles the
    // box that way, so a duplicated iods, version/flags, another
    // tag, a length that overruns or trails the box, a reserved
    // nibble that is not all ones, a URL that is not exactly its
    // string, missing profile indications, or a trailing descriptor
    // that does not tile the rest names no profiles it could use.
    const initial = movie.filter((box) => box.type === "iods");
    requireValue(initial.length <= 1);
    if (initial.length === 1) {
      const iods = initial[0];
      this.full(iods, 6);
      requireValue(this.u32(iods.data) === 0);
      // A descriptor is a one-byte tag, then an expandable length of
      // up to four 7-bit groups, most significant first, each but
      // the last flagged 0x80, then that many body bytes.
      const descriptor = (at: number, end: number) => {
        requireValue(at + 2 <= end);
        const tag = this.bytes[at++];
        let size = 0;
        let group = 0x80;
        for (let i = 0; i < 4 && group & 0x80; i++) {
          requireValue(at < end);
          group = this.bytes[at++];
          size = (size << 7) | (group & 0x7f);
        }
        requireValue(!(group & 0x80) && at + size <= end);
        return { tag, start: at, end: at + size };
      };
      const body = descriptor(iods.data + 4, iods.end);
      requireValue(body.tag === 0x10 && body.end === iods.end);
      requireValue(
        body.end - body.start >= 2 &&
          (this.bytes[body.start + 1] & 0x0f) === 0x0f,
      );
      if (this.bytes[body.start + 1] & 0x20) {
        requireValue(
          body.end - body.start >= 3 &&
            this.bytes[body.start + 2] === body.end - body.start - 3,
        );
      } else {
        requireValue(body.end - body.start >= 7);
        let at = body.start + 7;
        while (at < body.end) at = descriptor(at, body.end).end;
        requireValue(at === body.end);
      }
    }
    this.meta(movie);
    const movieTime = this.movieHeader(this.one(movie, "mvhd"));
    const tracks = movie.filter((box) => box.type === "trak");
    requireValue(tracks.length > 0 && tracks.length <= 16);
    let video: { width: number; height: number } | undefined;
    let longestTrack = 0;
    const trackIds = new Set<number>();
    for (const track of tracks) {
      const children = this.boxes(track.data, track.end);
      this.trackReferences(children);
      this.meta(children);
      this.userData(children);
      const edits = children.filter((box) => box.type === "edts");
      requireValue(
        edits.length <= 1,
        "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
        415,
      );
      const tkhd = this.one(children, "tkhd");
      const version = this.full(tkhd, 4, [0, 1]);
      this.full(tkhd, version ? 96 : 84, [version]);
      requireValue((this.u32(tkhd.data) & 1) === 1);
      // track_ID (ISO/IEC 14496-12) names the track for every reference
      // to it, so it is never zero and never shared by two tracks.
      const trackId = this.u32(tkhd.data + (version ? 20 : 12));
      requireValue(trackId > 0 && !trackIds.has(trackId));
      trackIds.add(trackId);
      const trackTicks = version
        ? this.u64(tkhd.data + 28)
        : this.u32(tkhd.data + 20);
      requireValue(trackTicks > 0 && trackTicks <= movieTime.ticks);
      longestTrack = Math.max(longestTrack, trackTicks);
      // The tkhd record past its track_ID and duration (ISO/IEC 14496-12):
      // only the enabled, in_movie and in_preview flag bits are defined,
      // the record is exactly 84 bytes (96 in version 1), the reserved
      // words and the reserved halfword after the volume are 0, and the
      // volume is not negative. Layer and alternate_group are the
      // record's own choices and are not read here.
      const volume = tkhd.data + (version ? 48 : 36);
      requireValue(
        tkhd.end - tkhd.data === (version ? 96 : 84) &&
          ((this.u32(tkhd.data) & 0xffffff) & ~7) === 0 &&
          this.u32(tkhd.data + (version ? 24 : 16)) === 0 &&
          this.u32(tkhd.data + (version ? 36 : 24)) === 0 &&
          this.u32(tkhd.data + (version ? 40 : 28)) === 0 &&
          this.view.getInt16(volume) >= 0 &&
          this.view.getUint16(volume + 2) === 0,
      );
      const mdia = this.one(children, "mdia");
      const media = this.boxes(mdia.data, mdia.end);
      this.userData(media);
      this.meta(media);
      const mdhd = this.one(media, "mdhd");
      // The mdhd record (ISO/IEC 14496-12), checked on its own before
      // anything reads inside it: exactly 24 bytes in version 0 or 36
      // in version 1 — no other version is defined — the flags are 0,
      // the language is a zero pad bit and three 5-bit values each
      // naming a lowercase letter (its ASCII value less 0x60, so 1 to
      // 26), and pre_defined is 0. The creation and modification times
      // are the record's own. The size is settled first, so a
      // truncated record is refused here rather than read past.
      const mdhdSize = mdhd.end - mdhd.data;
      requireValue(mdhdSize === 24 || mdhdSize === 36);
      const mdhdVersion = this.bytes[mdhd.data];
      requireValue(
        (mdhdVersion === 0 && mdhdSize === 24) ||
          (mdhdVersion === 1 && mdhdSize === 36),
      );
      const languageAt = mdhd.data + (mdhdVersion === 1 ? 32 : 20);
      const language = this.view.getUint16(languageAt);
      requireValue(
        (this.u32(mdhd.data) & 0xffffff) === 0 &&
          language >> 15 === 0 &&
          [10, 5, 0].every((shift) => {
            const letter = (language >> shift) & 0x1f;
            return letter >= 1 && letter <= 26;
          }) &&
          this.view.getUint16(languageAt + 2) === 0,
      );
      const mediaTime = this.time(mdhd, false);
      // An elng (ISO/IEC 14496-12 ExtendedLanguageTagBox) refines the
      // packed language code in mdhd: a full box whose only field is a
      // null-terminated UTF-8 string holding an RFC 5646 language tag.
      // A player picking a track by language reads this tag when it is
      // present, so one that is duplicated, carries version/flags, is
      // not terminated, has bytes after its terminator, or does not
      // read as a tag (subtags of 1-8 letters/digits joined by single
      // hyphens after a 2-8 letter language, or a grandfathered i- /
      // private-use x- marker) names no language the track can be
      // measured under.
      const languageTags = media.filter((box) => box.type === "elng");
      requireValue(languageTags.length <= 1);
      if (languageTags.length === 1) {
        const tag = languageTags[0];
        requireValue(
          tag.end - tag.data >= 7 &&
            this.u32(tag.data) === 0 &&
            this.bytes[tag.end - 1] === 0 &&
            /^(?:[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*|[iIxX](?:-[A-Za-z0-9]{1,8})+)$/.test(
              ascii(this.bytes, tag.data + 4, tag.end - tag.data - 5),
            ),
        );
      }
      const handler = this.one(media, "hdlr");
      this.full(handler, 24);
      // The handler record (ISO/IEC 14496-12) is version/flags 0, a
      // pre_defined word 0, the handler type, three reserved words 0, and
      // a NUL-terminated UTF-8 name (ffmpeg writes "VideoHandler" /
      // "SoundHandler"; an absent or empty name reads the same). Any
      // other fixed word, an unterminated name, bytes after the
      // terminator, or a name that is not UTF-8 does not read as the
      // handler this track declares.
      const handlerName = this.bytes.subarray(handler.data + 24, handler.end);
      let handlerNameReads =
        handlerName.length === 0 ||
        (handlerName[handlerName.length - 1] === 0 &&
          !handlerName.subarray(0, -1).includes(0));
      if (handlerNameReads && handlerName.length > 1)
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(
            handlerName.subarray(0, -1),
          );
        } catch {
          handlerNameReads = false;
        }
      requireValue(
        this.u32(handler.data) === 0 &&
          this.u32(handler.data + 4) === 0 &&
          [12, 16, 20].every((at) => this.u32(handler.data + at) === 0) &&
          handlerNameReads,
      );
      const kind = ascii(this.bytes, handler.data + 8, 4);
      requireValue(kind === "vide" || kind === "soun");
      const minf = this.one(media, "minf");
      const info = this.boxes(minf.data, minf.end);
      this.meta(info);
      const dinf = this.one(info, "dinf");
      const dref = this.one(this.boxes(dinf.data, dinf.end), "dref");
      this.full(dref, 8);
      // dref and stsd likewise define no flags; theirs are reserved 0.
      requireValue((this.u32(dref.data) & 0xffffff) === 0);
      const references = this.boxes(dref.data + 8, dref.end);
      requireValue(this.u32(dref.data + 4) === 1 && references.length === 1);
      const self = references[0];
      requireValue(
        self.type === "url " &&
          self.end - self.data === 4 &&
          this.u32(self.data) === 1,
      );
      // The media header describes this track's kind: a vmhd on a video
      // track, an smhd on a sound track, at most one (ISO/IEC 14496-12).
      // A vmhd is version 0 with flags 1 (0 reads the same), the one
      // graphicsmode the standard defines (0, copy), and three opcolor
      // values; an smhd is version/flags 0, a balance in signed 8.8 fixed
      // point from -1 (full left) to 1 (full right), and a reserved field
      // that must be zero. Either record at any other length, or the other
      // kind's header, does not read as this track's header.
      const headers = info.filter((box) =>
        ["vmhd", "smhd", "nmhd", "hmhd"].includes(box.type),
      );
      requireValue(
        headers.length <= 1 &&
          headers.every(
            (box) => box.type === (kind === "vide" ? "vmhd" : "smhd"),
          ),
      );
      if (headers.length === 1) {
        const header = headers[0];
        if (header.type === "vmhd")
          requireValue(
            header.end - header.data === 12 &&
              this.u32(header.data) <= 1 &&
              this.view.getUint16(header.data + 4) === 0,
          );
        else {
          const balance =
            header.end - header.data === 8
              ? this.view.getInt16(header.data + 4)
              : 0;
          requireValue(
            header.end - header.data === 8 &&
              this.u32(header.data) === 0 &&
              balance >= -256 &&
              balance <= 256 &&
              this.view.getUint16(header.data + 6) === 0,
          );
        }
      }
      const stbl = this.one(info, "stbl");
      const tables = this.boxes(stbl.data, stbl.end);
      this.meta(tables);
      const stsd = this.one(tables, "stsd");
      this.full(stsd, 8);
      requireValue((this.u32(stsd.data) & 0xffffff) === 0);
      const descriptions = this.boxes(stsd.data + 8, stsd.end);
      requireValue(this.u32(stsd.data + 4) === 1 && descriptions.length === 1);
      const entry = descriptions[0];
      requireValue(
        entry.end - entry.data >= 8 &&
          this.view.getUint16(entry.data + 6) === 1,
      );
      let edit: Box | undefined;
      let editStart = 0;
      if (edits.length) {
        const entries = this.boxes(edits[0].data, edits[0].end);
        requireValue(entries.length === 1 && entries[0].type === "elst");
        edit = entries[0];
        this.full(edit, 20);
        editStart = this.view.getInt32(edit.data + 12);
      }
      // An edit that starts past media time 0 skips leading media. On an audio
      // track that is the priming trim ffmpeg writes for every AAC encode: it
      // skips only the samples the encoder delayed, so it hides nothing to
      // hear, and the measured duration stays the movie's. ffmpeg 4 keeps the
      // whole media duration in tkhd; 7 and later write the edit's own there.
      // An edit from media time 0 delays nothing, whatever the track.
      const trimmedAudio = kind === "soun" && editStart > 0;
      if (!trimmedAudio)
        requireValue(
          Math.abs(
            trackTicks -
              (mediaTime.ticks * movieTime.timescale) / mediaTime.timescale,
          ) <= 1,
        );
      const frameSamples = trimmedAudio
        ? this.aacFrameSamples(entry, mediaTime.timescale)
        : undefined;
      if (trimmedAudio)
        requireValue(
          frameSamples !== undefined,
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
      if (edit) {
        const segment = BigInt(this.u32(edit.data + 8));
        const movieTicks = BigInt(movieTime.timescale);
        const numerator = BigInt(mediaTime.ticks) * movieTicks;
        const divisor = BigInt(mediaTime.timescale);
        const roundedUp = (numerator + divisor - 1n) / divisor;
        const oneEdit =
          edit.end - edit.data === 20 &&
          this.u32(edit.data) === 0 &&
          this.u32(edit.data + 4) === 1 &&
          editStart >= 0 &&
          this.u32(edit.data + 16) === 0x10000;
        if (trimmedAudio) {
          // The edit has to be the encoder's priming trim: it starts within the
          // samples an AAC-LC encoder delays (a later start hides leading
          // audio) and presents at least one sample. Its end, `segment` movie
          // ticks later, is within one movie tick's worth of samples of the
          // media's end (a shorter one hides trailing audio, a longer one
          // presents media the track does not have); ffmpeg rounds the edit and
          // the track duration separately, so that much slack is real. The
          // track duration is the edit's (7 and later) or the whole media's
          // (4), to within the movie tick each of them is rounded to.
          const duration = BigInt(trackTicks);
          const near = (a: bigint, b: bigint) => a - 1n <= b && b <= a + 1n;
          const tick = BigInt(mediaTime.timescale);
          const end =
            segment * tick - BigInt(mediaTime.ticks - editStart) * movieTicks;
          requireValue(
            oneEdit &&
              editStart <= AAC_PRIMING_SAMPLES &&
              mediaTime.ticks > editStart &&
              end >= -tick &&
              end <= tick &&
              (near(duration, segment) || near(duration, roundedUp)),
            "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
            415,
          );
        } else
          requireValue(
            oneEdit &&
              segment === BigInt(trackTicks) &&
              BigInt(trackTicks) === roundedUp,
            "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
            415,
          );
      }
      if (kind === "vide") {
        requireValue(!video && (this.u32(tkhd.data) & 1) === 1);
        requireValue(entry.end - entry.data >= 78);
        const configs: Record<string, string> = {
          avc1: "avcC",
          avc3: "avcC",
          hvc1: "hvcC",
          hev1: "hvcC",
          mp4v: "esds",
          av01: "av1C",
          vp09: "vpcC",
        };
        requireValue(Object.hasOwn(configs, entry.type));
        // The 78 fixed bytes before the codec boxes are the
        // VisualSampleEntry record (ISO/IEC 14496-12): six reserved bytes,
        // pre_defined and a reserved halfword, three pre_defined words, the
        // coded size, horizontal and vertical resolution, a reserved word,
        // frame_count, the 32-byte compressorname, depth and a last
        // pre_defined. The reserved and pre_defined fields are defined as
        // 0, frame_count as 1, depth as 0x0018 and the last pre_defined as
        // -1; a zero resolution names no display density, and
        // compressorname is a length byte of at most 31, that many bytes of
        // text, then zero padding. Only the size and the data reference
        // index were read, so a record no encoder writes measured as valid.
        const nameLength = this.bytes[entry.data + 42];
        requireValue(
          this.bytes
            .subarray(entry.data, entry.data + 6)
            .every((byte) => byte === 0) &&
            this.u32(entry.data + 8) === 0 &&
            [12, 16, 20].every((at) => this.u32(entry.data + at) === 0) &&
            this.u32(entry.data + 28) > 0 &&
            this.u32(entry.data + 32) > 0 &&
            this.u32(entry.data + 36) === 0 &&
            this.view.getUint16(entry.data + 40) === 1 &&
            nameLength <= 31 &&
            this.bytes
              .subarray(entry.data + 43 + nameLength, entry.data + 74)
              .every((byte) => byte === 0) &&
            this.view.getUint16(entry.data + 74) === 0x18 &&
            this.view.getUint16(entry.data + 76) === 0xffff,
        );
        const details = this.boxes(entry.data + 78, entry.end);
        this.bitrate(details);
        const config = this.one(details, configs[entry.type]);
        requireValue(
          config.end - config.data >=
            (config.type === "hvcC" ? 23 : config.type === "avcC" ? 7 : 4),
        );
        if (config.type === "avcC" || config.type === "hvcC")
          requireValue(this.bytes[config.data] === 1);
        if (config.type === "avcC") {
          // An AVCDecoderConfigurationRecord (ISO/IEC 14496-15) is more
          // than its version byte: reserved bits, then the SPS and PPS
          // NAL units a decoder needs before the first sample, each
          // length-prefixed. The profile bytes summarize the first SPS,
          // so a record whose parameter sets do not tile the box, or
          // disagree with that summary, names a stream no decoder can
          // start. Bytes after the PPS (the high-profile extension)
          // stay unread.
          const at = config.data;
          requireValue(
            (this.bytes[at + 4] & 0xfc) === 0xfc &&
              // Byte 4 ends in lengthSizeMinusOne: only 0, 1 and 3 name a
              // NAL length prefix a decoder reads; 2 is reserved.
              (this.bytes[at + 4] & 0x03) !== 2 &&
              (this.bytes[at + 5] & 0xe0) === 0xe0,
          );
          let cursor = at + 6;
          const parameterSets = (count: number, nalType: number) => {
            requireValue(count > 0);
            for (let i = 0; i < count; i++) {
              requireValue(cursor + 2 <= config.end);
              const length = this.view.getUint16(cursor);
              cursor += 2;
              requireValue(
                length > 0 &&
                  cursor + length <= config.end &&
                  (this.bytes[cursor] & 0x9f) === nalType,
              );
              if (nalType === 7 && i === 0)
                requireValue(
                  length >= 4 &&
                    this.bytes[cursor + 1] === this.bytes[at + 1] &&
                    this.bytes[cursor + 2] === this.bytes[at + 2] &&
                    this.bytes[cursor + 3] === this.bytes[at + 3],
                );
              cursor += length;
            }
          };
          parameterSets(this.bytes[at + 5] & 0x1f, 7);
          requireValue(cursor < config.end);
          parameterSets(this.bytes[cursor++], 8);
        }
        if (config.type === "hvcC") {
          // An HEVCDecoderConfigurationRecord (ISO/IEC 14496-15) is more
          // than its version byte: a fixed header whose reserved bits are
          // set, then numOfArrays length-prefixed NAL units grouped by
          // type. An hvc1 stream keeps its VPS, SPS and PPS only here, so
          // a record whose arrays do not tile the box, or whose NAL units
          // are not the type their array names, is a stream no decoder
          // can start. A hev1 stream may carry its parameter sets in
          // band, so only the tiling is required of it.
          const at = config.data;
          requireValue(
            (this.bytes[at + 13] & 0xf0) === 0xf0 &&
              (this.bytes[at + 15] & 0xfc) === 0xfc &&
              (this.bytes[at + 16] & 0xfc) === 0xfc &&
              (this.bytes[at + 17] & 0xf8) === 0xf8 &&
              (this.bytes[at + 18] & 0xf8) === 0xf8 &&
              // Byte 21 ends in lengthSizeMinusOne: only 0, 1 and 3 name a
              // NAL length prefix a decoder reads; 2 is reserved.
              (this.bytes[at + 21] & 0x03) !== 2,
          );
          let cursor = at + 23;
          const parameterSets = new Set<number>();
          for (let array = 0; array < this.bytes[at + 22]; array++) {
            requireValue(cursor + 3 <= config.end);
            const header = this.bytes[cursor];
            const nalType = header & 0x3f;
            const count = this.view.getUint16(cursor + 1);
            requireValue((header & 0x40) === 0 && count > 0);
            parameterSets.add(nalType);
            cursor += 3;
            for (let i = 0; i < count; i++) {
              requireValue(cursor + 2 <= config.end);
              const length = this.view.getUint16(cursor);
              cursor += 2;
              // The two-byte NAL header: forbidden_zero_bit, the unit
              // type the array names, then layer and temporal IDs whose
              // temporal_id_plus1 is never zero.
              requireValue(
                length >= 2 &&
                  cursor + length <= config.end &&
                  (this.bytes[cursor] & 0x80) === 0 &&
                  ((this.bytes[cursor] >> 1) & 0x3f) === nalType &&
                  (this.bytes[cursor + 1] & 0x07) !== 0,
              );
              cursor += length;
            }
          }
          requireValue(cursor === config.end);
          if (entry.type === "hvc1")
            requireValue(
              [32, 33, 34].every((type) => parameterSets.has(type)),
            );
        }
        if (config.type === "av1C") {
          // AV1CodecConfigurationRecord: marker and version in the first
          // byte, then profile/level, tier and colour flags, and a byte of
          // reserved bits around the presentation-delay flag. Whatever
          // follows is configOBUs, which must tile the box: each OBU has
          // its size field present (LEB128) and its payload inside the
          // box, and a sequence header may appear only once, first, and
          // naming the record's profile.
          const at = config.data;
          // The fixed header is four bytes; reads past config.end would
          // coerce to zero under the masks below, so state the length
          // here rather than rely on the generic config minimum above.
          requireValue(config.end - at >= 4);
          const profile = this.bytes[at + 1] >> 5;
          requireValue(
            this.bytes[at] === 0x81 &&
              profile <= 2 &&
              // twelve_bit is only read when high_bitdepth is set.
              (this.bytes[at + 2] & 0x60) !== 0x20 &&
              (this.bytes[at + 3] & 0xe0) === 0 &&
              ((this.bytes[at + 3] & 0x10) !== 0 ||
                (this.bytes[at + 3] & 0x0f) === 0),
          );
          let obu = at + 4;
          let first = true;
          while (obu < config.end) {
            const header = this.bytes[obu++];
            const type = (header >> 3) & 0x0f;
            requireValue(
              (header & 0x80) === 0 && type !== 0 && (header & 0x02) !== 0,
            );
            if (header & 0x04) {
              requireValue(obu < config.end && (this.bytes[obu++] & 0x07) === 0);
            }
            let size = 0;
            let shift = 0;
            let group = 0x80;
            while (group & 0x80) {
              requireValue(obu < config.end && shift < 56);
              group = this.bytes[obu++];
              size += (group & 0x7f) * 2 ** shift;
              shift += 7;
            }
            requireValue(obu + size <= config.end);
            if (type === 1)
              requireValue(
                first && size > 0 && this.bytes[obu] >> 5 === profile,
              );
            obu += size;
            first = false;
          }
        }
        if (config.type === "vpcC") {
          // VPCodecConfigurationBox is a FullBox (version 1, flags 0)
          // holding one twelve-byte record: profile, level, bit depth and
          // chroma subsampling packed with the full-range flag, the three
          // colour bytes, and a codecInitializationDataSize that must be 0
          // for VP9, so nothing may trail the record. The profile bounds
          // the depth and subsampling it can carry, and RGB matrix
          // coefficients (0) require 4:4:4.
          const at = config.data;
          const profile = this.bytes[at + 4];
          const level = this.bytes[at + 5];
          const bitDepth = this.bytes[at + 6] >> 4;
          const chroma = (this.bytes[at + 6] >> 1) & 0x07;
          requireValue(
            config.end - at === 12 &&
              this.u32(at) === 0x01000000 &&
              profile <= 3 &&
              [
                0, 10, 11, 20, 21, 30, 31, 40, 41, 50, 51, 52, 60, 61, 62,
              ].includes(level) &&
              (profile < 2
                ? bitDepth === 8
                : bitDepth === 10 || bitDepth === 12) &&
              (profile % 2 === 0 ? chroma <= 1 : chroma === 2 || chroma === 3) &&
              (this.bytes[at + 9] !== 0 || chroma === 3) &&
              this.view.getUint16(at + 10) === 0,
          );
        }
        if (entry.type === "mp4v") {
          // An mp4v entry keeps its decoder configuration in an esds
          // (ISO 14496-14): an ES_Descriptor holding a
          // DecoderConfigDescriptor for MPEG-4 Visual (object type
          // 0x20, visual stream type 4) whose DecoderSpecificInfo is
          // the visual object sequence a decoder starts from, then an
          // optional SLConfigDescriptor. Presence alone names nothing
          // a decoder can start.
          requireValue(this.u32(config.data) === 0);
          const stream = this.descriptor(config.data + 4, config.end);
          requireValue(
            stream?.tag === 0x03 &&
              stream.end === config.end &&
              stream.end - stream.start >= 3,
          );
          const flags = this.bytes[stream!.start + 2];
          // A URL flag would add a string with no set length.
          requireValue((flags & 0x40) === 0);
          const decoder = this.descriptor(
            stream!.start + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0),
            stream!.end,
          );
          requireValue(
            decoder?.tag === 0x04 &&
              decoder.end - decoder.start >= 13 &&
              this.bytes[decoder.start] === 0x20 &&
              this.bytes[decoder.start + 1] >> 2 === 4 &&
              (this.bytes[decoder.start + 1] & 0x01) === 1,
          );
          // The 13 fixed bytes precede the DecoderSpecificInfo, which
          // tiles the rest of the DecoderConfigDescriptor and opens
          // with the visual object sequence start code and its
          // profile/level byte.
          const specific = this.descriptor(decoder!.start + 13, decoder!.end);
          requireValue(
            specific?.tag === 0x05 &&
              specific.end === decoder!.end &&
              specific.end - specific.start >= 5 &&
              this.bytes[specific.start] === 0 &&
              this.bytes[specific.start + 1] === 0 &&
              this.bytes[specific.start + 2] === 1 &&
              this.bytes[specific.start + 3] === 0xb0,
          );
          if (decoder!.end < stream!.end) {
            const sync = this.descriptor(decoder!.end, stream!.end);
            requireValue(sync?.tag === 0x06 && sync.end === stream!.end);
          }
        }
        const colour = details.filter((box) => box.type === "colr");
        requireValue(colour.length <= 1);
        if (colour.length === 1) {
          // ColourInformationBox (ISO/IEC 14496-12) opens with a
          // colour_type: "nclx" carries primaries, transfer and matrix
          // code points plus a full-range flag whose low seven bits are
          // reserved, "nclc" (QuickTime) the same code points with no
          // range byte, and "rICC"/"prof" an ICC profile whose size word
          // covers it and whose "acsp" signature sits at offset 36, as
          // the WebP/JPEG ICC checks require. Anything else names a
          // colour description no reader could apply, so the measured
          // dimensions would be served with colour left to guesswork.
          const box = colour[0];
          const length = box.end - box.data;
          const type = length >= 4 ? ascii(this.bytes, box.data, 4) : "";
          requireValue(
            type === "nclx"
              ? length === 11 && (this.bytes[box.data + 10] & 0x7f) === 0
              : type === "nclc"
                ? length === 10
                : (type === "rICC" || type === "prof") &&
                  length >= 4 + 128 &&
                  this.u32(box.data + 4) === length - 4 &&
                  ascii(this.bytes, box.data + 4 + 36, 4) === "acsp",
          );
        }
        const fieldOrder = details.filter((box) => box.type === "fiel");
        requireValue(
          fieldOrder.length <= 1 &&
            fieldOrder.every((box) => {
              // The QuickTime field-order extension is exactly two
              // bytes: a field count (1 progressive, 2 interlaced) and
              // an ordering. Progressive carries ordering 0 (TN2162);
              // interlaced carries 0 unknown, 1 top field first or 2
              // bottom field first in the original dominance values, or
              // TN2162's 6, 9 and 14 stored/temporal layouts. Anything
              // else names a scan no reader could apply, so the
              // measured dimensions would be served with the field
              // order left to guesswork.
              if (box.end - box.data !== 2) return false;
              const count = this.bytes[box.data];
              const ordering = this.bytes[box.data + 1];
              return count === 1
                ? ordering === 0
                : count === 2 && [0, 1, 2, 6, 9, 14].includes(ordering);
            }),
        );
        const pixelAspect = details.filter((box) => box.type === "pasp");
        requireValue(
          pixelAspect.length <= 1 &&
            pixelAspect.every(
              (box) =>
                box.end - box.data === 8 &&
                this.u32(box.data) > 0 &&
                this.u32(box.data) === this.u32(box.data + 4),
            ) &&
            !details.some((box) => box.type === "clap"),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
        const dimensions = imageDimensions(
          this.view.getUint16(entry.data + 24),
          this.view.getUint16(entry.data + 26),
        );
        const matrix = tkhd.data + (version ? 52 : 40);
        const identityMatrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
        requireValue(
          identityMatrix.every(
            (value, i) => this.u32(matrix + i * 4) === value,
          ),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
        const at = tkhd.data + (version ? 88 : 76);
        requireValue(
          this.u32(at) === dimensions.width * 65536 &&
            this.u32(at + 4) === dimensions.height * 65536,
        );
        video = dimensions;
      } else {
        // An audio track presents no picture (ISO/IEC 14496-12): its
        // tkhd width and height are 0, and a matrix other than identity
        // transforms a presentation it does not have.
        const matrix = tkhd.data + (version ? 52 : 40);
        const identityMatrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
        requireValue(
          identityMatrix.every(
            (value, i) => this.u32(matrix + i * 4) === value,
          ),
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
        const at = tkhd.data + (version ? 88 : 76);
        requireValue(this.u32(at) === 0 && this.u32(at + 4) === 0);
        // Every audio entry can carry child boxes, the `btrt` among them,
        // after its record: 28 bytes for version 0, and the QuickTime
        // version 1/2 records run 44/64 bytes before the children start.
        // A version whose record length is not known here cannot be
        // located past, so it is unsupported rather than misread.
        requireValue(entry.end - entry.data >= 28);
        const recordVersion = this.view.getUint16(entry.data + 8);
        const record = { 0: 28, 1: 44, 2: 64 }[recordVersion];
        requireValue(
          record !== undefined,
          "SOCIAL_MEDIA_MP4_MEASUREMENT_UNSUPPORTED",
          415,
        );
        // The six reserved bytes of the common SampleEntry precede its
        // data reference. Check the complete known record before reading
        // fields or walking any child configuration boxes.
        requireValue(
          entry.end - entry.data >= record &&
            this.u32(entry.data) === 0 &&
            this.view.getUint16(entry.data + 4) === 0,
        );
        // ISO/IEC 14496-12 AudioSampleEntry (version zero) defines two
        // reserved words, channel count, sample size, two zero halfwords
        // and a whole, nonzero 16.16 sample rate. Do not equate that rate
        // to the media timescale or the codec's own configuration.
        // QuickTime versions 1/2 have different fields/extended records;
        // preserve their existing codec-specific interpretation.
        if (recordVersion === 0)
          requireValue(
            this.u32(entry.data + 8) === 0 &&
              this.u32(entry.data + 12) === 0 &&
              this.view.getUint16(entry.data + 16) > 0 &&
              this.view.getUint16(entry.data + 18) > 0 &&
              this.view.getUint16(entry.data + 20) === 0 &&
              this.view.getUint16(entry.data + 22) === 0 &&
              this.view.getUint16(entry.data + 24) > 0 &&
              this.view.getUint16(entry.data + 26) === 0,
          );
        const details = this.boxes(entry.data + record, entry.end);
        this.bitrate(details);
        // An entry whose codec keeps a configuration record of its own has
        // to carry one that reads: the sample tables can tile perfectly
        // around audio no decoder can start.
        if (entry.type === "alac")
          this.alacConfig(details, entry, recordVersion);
        if (entry.type === "fLaC") this.flacConfig(details);
        if (entry.type === "ac-3" || entry.type === "ec-3")
          this.ac3Config(entry, details);
        if (entry.type === "Opus") this.opus(entry, details);
        // A trimmed track's `mp4a` configuration is already read strictly
        // as AAC-LC for the priming bound; an untrimmed one still has to
        // carry a configuration that reads as audio.
        if (entry.type === "mp4a" && !trimmedAudio) this.mp4aConfig(details);
      }
      // The audio trim is bounded as AAC-LC priming, and samples() refuses
      // any nonzero ctts offset on it; the presentation tiling check is for
      // a video delay. A track without an edit list presents from media time
      // 0 (editStart stays 0), like a zero-delay edit, so it is tiled too.
      this.samples(
        tables,
        mediaTime.ticks,
        mdats,
        trimmedAudio ? undefined : editStart,
        frameSamples,
        trimmedAudio,
        entry.type,
      );
    }
    // next_track_ID (ISO/IEC 14496-12) is never zero and is larger than
    // every track_ID in use, unless it is all ones for unknown.
    requireValue(
      movieTime.nextTrackId === 0xffffffff ||
        [...trackIds].every((trackId) => movieTime.nextTrackId > trackId),
    );
    requireValue(video && longestTrack === movieTime.ticks);
    this.occupied.sort((a, b) => a.start - b.start);
    requireValue(
      this.occupied.every(
        (range, i) => i === 0 || range.start >= this.occupied[i - 1].end,
      ),
    );
    const duration = movieTime.ticks / movieTime.timescale;
    requireValue(Number.isFinite(duration) && duration > 0);
    return { mime_type: "video/mp4", ...video, duration_seconds: duration };
  }
}

function measure(bytes: Uint8Array): Measurement {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  if (bytes[0] === 137 && ascii(bytes, 1, 3) === "PNG") return png(bytes);
  if (ascii(bytes, 0, 4) === "RIFF") return webp(bytes);
  if (bytes.length >= 8 && ascii(bytes, 4, 4) === "ftyp")
    return new Mp4Inspection(bytes).inspect();
  throw new SocialMediaError("SOCIAL_MEDIA_FORMAT_UNSUPPORTED", 415);
}

/** Shared actual-byte inspection for original generation import and social export.
 * Values come from validated container bytes, never requested ratio/duration. */
export const inspectGeneratedMediaBytes = measure;

/** undefined: serve the whole snapshot; null: 416. Only one byte range is served.
 * Another range unit (MUST be ignored, RFC 9110 section 14.2) or several ranges
 * leave the field ignored rather than answering 416 to satisfiable ranges. */
function selectedRange(header: string, size: number) {
  // Range unit names are case-insensitive (RFC 9110 section 14.1), so
  // "Bytes=2-5" is the same byte range, not an unknown unit to ignore.
  if (!/^bytes=[^,]*$/i.test(header)) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  // Positions are any digit string (RFC 9110 section 14.1.1). A value past the
  // safe-integer range is still past the snapshot size, which is a safe integer:
  // a first-pos there is unsatisfiable, while a last-pos or suffix-length there
  // selects the rest or the whole snapshot (section 14.1.2), as a smaller one does.
  const start = match[1] ? Number(match[1]) : null;
  const end = match[2] ? Number(match[2]) : null;
  if (start === null) {
    if (!end || end < 1) return null;
    return { start: Math.max(0, size - end), end: size - 1 };
  }
  if (start >= size || (end !== null && end < start)) return null;
  return { start, end: Math.min(end ?? size - 1, size - 1) };
}

function privateHeaders() {
  return new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
}

export class ImmutableMediaExporter {
  private readonly origin: string;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly reader: OwnedMediaPort;
  private readonly bucket: SocialMediaBucket;
  private readonly beforeExport?: (
    receipt: SocialExportReceipt,
  ) => Promise<void>;
  private readonly afterExport?: (
    receipt: SocialExportReceipt,
  ) => Promise<void>;
  constructor(options: {
    reader: OwnedMediaPort;
    bucket: SocialMediaBucket;
    origin: string;
    maxBytes?: number;
    now?: () => number;
    beforeExport?: (receipt: SocialExportReceipt) => Promise<void>;
    afterExport?: (receipt: SocialExportReceipt) => Promise<void>;
  }) {
    let url: URL;
    try {
      url = new URL(options.origin);
    } catch {
      throw new SocialMediaError("SOCIAL_MEDIA_EXPORT_ORIGIN_INVALID", 503);
    }
    requireValue(
      url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash,
      "SOCIAL_MEDIA_EXPORT_ORIGIN_INVALID",
      503,
    );
    const configured = options.maxBytes ?? INLINE_MAX_BYTES;
    requireValue(
      Number.isSafeInteger(configured) && configured > 0,
      "SOCIAL_MEDIA_EXPORT_LIMIT_INVALID",
      503,
    );
    this.origin = url.origin;
    this.maxBytes = Math.min(configured, INLINE_MAX_BYTES);
    this.now = options.now ?? Date.now;
    this.reader = options.reader;
    this.bucket = options.bucket;
    this.beforeExport = options.beforeExport;
    this.afterExport = options.afterExport;
  }
  async prepare(
    scope: SocialScope,
    ref: ArtifactRef,
    retainUntilMs: number,
  ): Promise<ExportedMedia> {
    requireValue(
      scope && identity(scope.owner_id) && identity(scope.project_id),
      "SOCIAL_MEDIA_SCOPE_INVALID",
      403,
    );
    const ownedScope = Object.freeze({
      owner_id: scope.owner_id,
      project_id: scope.project_id,
    });
    const pinned = Object.freeze(snapshotRef(ref));
    requireValue(
      Number.isSafeInteger(retainUntilMs) &&
        retainUntilMs > this.clock() &&
        retainUntilMs <= 8.64e15,
      "SOCIAL_MEDIA_LEASE_INVALID",
    );
    let source: Awaited<ReturnType<OwnedMediaPort["read"]>>;
    try {
      source = await this.reader.read(ownedScope, pinned);
    } catch (error) {
      if (error instanceof SocialMediaError) throw error;
      throw new SocialMediaError("SOCIAL_MEDIA_SOURCE_UNAVAILABLE", 503);
    }
    requireValue(
      source &&
        source.owner_id === ownedScope.owner_id &&
        source.project_id === ownedScope.project_id &&
        source.artifact_id === pinned.artifact_id,
      "SOCIAL_MEDIA_OWNERSHIP_MISMATCH",
      403,
    );
    for (const field of PIN_FIELDS)
      requireValue(
        source[field] === pinned[field],
        "SOCIAL_MEDIA_ROOM_PIN_MISMATCH",
        409,
      );
    requireValue(
      typeof source.content_sha256 === "string" &&
        HASH.test(source.content_sha256) &&
        hashHex(source.content_sha256) === hashHex(pinned.content_sha256),
      "SOCIAL_MEDIA_INTEGRITY_FAILED",
      409,
    );
    const bytes = snapshotBytes(source.bytes, source.size_bytes, this.maxBytes);
    requireValue(
      MIMES.has(source.mime_type),
      "SOCIAL_MEDIA_FORMAT_UNSUPPORTED",
      415,
    );
    requireValue(
      typeof source.is_aigc === "boolean",
      "SOCIAL_MEDIA_PROVENANCE_INVALID",
    );
    const isAigc = source.is_aigc;
    const declaredMime = source.mime_type;
    const provenance = provenanceSnapshot(source.provenance);
    const measured = measure(bytes);
    requireValue(
      measured.mime_type === declaredMime,
      "SOCIAL_MEDIA_MIME_MISMATCH",
      409,
    );
    const checksum = await digest(bytes);
    requireValue(
      checksum === hashHex(pinned.content_sha256),
      "SOCIAL_MEDIA_INTEGRITY_FAILED",
      409,
    );
    const provenanceHash = await digest(new TextEncoder().encode(provenance));
    requireValue(retainUntilMs > this.clock(), "SOCIAL_MEDIA_LEASE_EXPIRED", 409);
    const token = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const key =
      STORAGE_PREFIX + (await digest(new TextEncoder().encode(token)));
    const metadata: Record<string, string> = {
      schema: SCHEMA,
      owner_id: ownedScope.owner_id,
      project_id: ownedScope.project_id,
      artifact_id: pinned.artifact_id,
      content_sha256: checksum,
      provenance_sha256: provenanceHash,
      is_aigc: String(isAigc),
      size_bytes: String(bytes.byteLength),
      expires_at_ms: String(retainUntilMs),
      width: String(measured.width),
      height: String(measured.height),
    };
    for (const field of PIN_FIELDS) {
      if (pinned[field] !== undefined) metadata[field] = String(pinned[field]);
    }
    if (measured.duration_seconds !== undefined)
      metadata.duration_seconds = String(measured.duration_seconds);
    const receipt: SocialExportReceipt = {
      key,
      url: this.origin + FETCH_PREFIX + token,
      scope: ownedScope,
      artifact_id: pinned.artifact_id,
      content_sha256: checksum,
      expires_at_ms: retainUntilMs,
    };
    // Persist the exact cleanup authority and its durable wake BEFORE storage.
    // A crash/lost response cannot leave a newly written snapshot untracked.
    await this.beforeExport?.(receipt);
    requireValue(retainUntilMs > this.clock(), "SOCIAL_MEDIA_LEASE_EXPIRED", 409);
    let stored: R2Object | null;
    try {
      stored = await this.bucket.put(key, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        sha256: checksum,
        httpMetadata: {
          contentType: measured.mime_type,
          cacheControl: "private, no-store",
          contentDisposition: "inline",
        },
        customMetadata: metadata,
      });
    } catch {
      throw new SocialMediaError(
        "SOCIAL_MEDIA_EXPORT_STORAGE_UNAVAILABLE",
        503,
      );
    }
    requireValue(stored, "SOCIAL_MEDIA_EXPORT_IMMUTABILITY_CONFLICT", 503);
    requireValue(
      stored.size === bytes.byteLength &&
        this.validObject(stored) &&
        stored.httpMetadata?.contentType === measured.mime_type &&
        Object.entries(metadata).every(
          ([field, value]) => stored.customMetadata?.[field] === value,
        ),
      "SOCIAL_MEDIA_EXPORT_INTEGRITY_FAILED",
      503,
    );
    await this.afterExport?.(receipt);
    return {
      ...measured,
      size_bytes: bytes.byteLength,
      content_sha256: pinned.content_sha256,
      is_aigc: isAigc,
      expires_at: new Date(retainUntilMs).toISOString(),
      artifact: { ...pinned },
      url: receipt.url,
    };
  }
  private readClock(): number | null {
    if (typeof this.now !== "function") return null;
    try {
      const now = this.now();
      return validClock(now) ? now : null;
    } catch {
      return null;
    }
  }
  private clock(): number {
    const now = this.readClock();
    requireValue(now !== null, "SOCIAL_CLOCK_INVALID", 500);
    return now;
  }
  private validObject(object: R2Object): boolean {
    const now = this.readClock();
    if (now === null) return false;
    const meta = object.customMetadata;
    if (!meta || meta.schema !== SCHEMA) return false;
    const expires = Number(meta.expires_at_ms);
    const checksum = object.checksums.sha256;
    return (
      identity(meta.owner_id) &&
      identity(meta.project_id) &&
      identity(meta.artifact_id) &&
      /^[a-f0-9]{64}$/.test(meta.content_sha256) &&
      /^[a-f0-9]{64}$/.test(meta.provenance_sha256) &&
      (meta.is_aigc === "true" || meta.is_aigc === "false") &&
      Number.isSafeInteger(expires) &&
      expires > now &&
      Number.isSafeInteger(object.size) &&
      object.size > 0 &&
      object.size <= this.maxBytes &&
      meta.size_bytes === String(object.size) &&
      MIMES.has(object.httpMetadata?.contentType ?? "") &&
      !!checksum &&
      Array.from(new Uint8Array(checksum), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("") === meta.content_sha256
    );
  }
  async serve(request: Request): Promise<Response> {
    const headers = privateHeaders();
    const missing = () =>
      new Response(null, { status: 404, headers: privateHeaders() });
    const unavailable = () =>
      new Response(null, { status: 503, headers: privateHeaders() });
    const url = new URL(request.url);
    const match = /^\/_social\/media\/([a-f0-9]{64})$/.exec(url.pathname);
    if (url.origin !== this.origin || url.search || !match) return missing();
    if (request.method !== "GET" && request.method !== "HEAD") {
      headers.set("Allow", "GET, HEAD");
      return new Response(null, { status: 405, headers });
    }
    // A lease's expiry cannot be judged without a valid clock.
    if (this.readClock() === null) return unavailable();
    const key =
      STORAGE_PREFIX + (await digest(new TextEncoder().encode(match[1])));
    let head: R2Object | null;
    try {
      head = await this.bucket.head(key);
    } catch {
      return unavailable();
    }
    if (!head || !this.validObject(head)) return missing();
    headers.set("Content-Type", head.httpMetadata!.contentType!);
    headers.set("Accept-Ranges", "bytes");
    // RFC 9110 sections 13.1.1-13.1.2 and 13.2.2: If-Match and
    // If-None-Match MUST be evaluated before the method, ahead of Range.
    // This route issues no ETag, so a specific entity-tag can never
    // match, while "*" matches this existing snapshot: an If-Match tag
    // list without "*" is a failed precondition, and If-None-Match: *
    // on GET/HEAD means the client's copy is current. A specific
    // If-None-Match tag never matches, so the snapshot is served.
    // The wildcard is the entire field value (sections 13.1.1-13.1.2),
    // never a list element: section 8.8.3 permits commas and asterisks
    // inside a quoted opaque tag, so splitting on commas would read
    // the specific tag "x,*,y" as a wildcard. Compare the whole field
    // after HTTP whitespace handling; a present non-wildcard If-Match
    // (including an empty one) stays distinct from an absent field.
    const isWildcard = (field: string) =>
      request.headers.get(field)?.replace(/^[ \t]+|(?<![ \t])[ \t]+$/g, "") === "*";
    const ifMatch = request.headers.get("If-Match");
    if (ifMatch !== null && !isWildcard("If-Match"))
      return new Response(null, { status: 412, headers });
    if (isWildcard("If-None-Match"))
      return new Response(null, { status: 304, headers });
    // RFC 9110 section 14.2: range handling is defined only for GET; a server
    // MUST ignore Range on other methods, so HEAD describes the whole snapshot.
    // Section 13.1.5 likewise requires ignoring Range when the If-Range
    // validator does not match the current representation, so a resuming
    // client never splices a slice of one representation onto another. This
    // route issues no ETag or Last-Modified validator, so no If-Range value
    // can match and any such field leaves Range ignored.
    const rangeHeader =
      request.method === "GET" && request.headers.get("If-Range") === null
        ? request.headers.get("Range")
        : null;
    const range =
      rangeHeader === null ? undefined : selectedRange(rangeHeader, head.size);
    if (range === null) {
      headers.set("Content-Range", `bytes */${head.size}`);
      return new Response(null, { status: 416, headers });
    }
    const length = range ? range.end - range.start + 1 : head.size;
    headers.set("Content-Length", String(length));
    if (range)
      headers.set(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${head.size}`,
      );
    if (request.method === "HEAD")
      return new Response(null, { status: range ? 206 : 200, headers });
    let object: R2ObjectBody | R2Object | null;
    try {
      object = await this.bucket.get(key, {
        onlyIf: { etagMatches: head.etag },
        ...(range ? { range: { offset: range.start, length } } : {}),
      });
    } catch {
      return unavailable();
    }
    if (
      !object ||
      !("body" in object) ||
      !this.validObject(head) ||
      !this.validObject(object) ||
      object.etag !== head.etag ||
      object.version !== head.version ||
      object.httpMetadata?.contentType !== head.httpMetadata?.contentType ||
      Object.entries(head.customMetadata!).some(
        ([field, value]) => object.customMetadata?.[field] !== value,
      ) ||
      (range
        ? !object.range ||
          !("offset" in object.range) ||
          !("length" in object.range) ||
          ("suffix" in object.range && object.range.suffix !== undefined) ||
          object.range.offset !== range.start ||
          object.range.length !== length
        : object.range !== undefined &&
          (!("offset" in object.range) ||
            !("length" in object.range) ||
            ("suffix" in object.range && object.range.suffix !== undefined) ||
            object.range.offset !== 0 || object.range.length !== head.size))
    ) {
      if (object && "body" in object) {
        try {
          await object.body.cancel();
        } catch {
          /* A failed body remains private. */
        }
      }
      return missing();
    }
    return new Response(object.body, { status: range ? 206 : 200, headers });
  }
}

/** Public route seam for a persisted lease; it never reads an owned source. */
export function serveSocialMedia(
  request: Request,
  bucket: R2Bucket,
  origin: string,
): Promise<Response> {
  const reader: OwnedMediaPort = {
    async read() {
      throw new SocialMediaError("SOCIAL_MEDIA_SOURCE_UNAVAILABLE", 503);
    },
  };
  return new ImmutableMediaExporter({ reader, bucket, origin }).serve(request);
}
