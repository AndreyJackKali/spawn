/**
 * Pure-TypeScript GLB v2 parser, screen-material patcher, and @backroom/lattice
 * yardIndex.js / yard/<id>.js generator. Zero native dependencies.
 */
import { sceneBounds } from "../../../lattice/glb-bounds.mjs";

export const MAX_GLB_BYTES = 6 * 1024 * 1024;
const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

export interface GltfMaterial {
  name?: string;
  doubleSided?: boolean;
  emissiveFactor?: [number, number, number];
  emissiveTexture?: { index: number; texCoord?: number };
  extensions?: {
    KHR_materials_emissive_strength?: { emissiveStrength?: number };
    [k: string]: unknown;
  };
  pbrMetallicRoughness?: {
    baseColorFactor?: [number, number, number, number];
    baseColorTexture?: { index: number; texCoord?: number };
    metallicFactor?: number;
    roughnessFactor?: number;
    metallicRoughnessTexture?: { index: number; texCoord?: number };
  };
  [k: string]: unknown;
}

export interface GltfJson {
  asset?: { version?: string };
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  buffers?: Array<{ byteLength: number; uri?: string }>;
  bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number; target?: number }>;
  images?: Array<{ bufferView?: number; mimeType?: string; uri?: string }>;
  textures?: Array<{ source?: number; sampler?: number; extensions?: Record<string, unknown> }>;
  accessors?: Array<{ count: number; min?: number[]; max?: number[] }>;
  meshes?: Array<{ primitives?: Array<{ attributes?: { POSITION?: number }; indices?: number; mode?: number }> }>;
  materials?: GltfMaterial[];
  [k: string]: unknown;
}

export interface ParsedGlb {
  gltf: GltfJson;
  bin: Uint8Array;
}

export interface YardInspectResult {
  ok: true;
  bytes: Uint8Array;
  matsPatched: number;
  tris: number;
  /** The middle of the model's underside, from its own origin. Spawn moves that point to 0, and the game moves it back. */
  x: number;
  y: number;
  z: number;
  h: number;
  bounds: number;
  yardMat: Array<[number, number, number, number]>;
  yardMetal: number[];
}

export interface YardSkipResult {
  ok: false;
  reason: string;
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function writeU32LE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function pad4(bytes: Uint8Array, fillByte: number): Uint8Array {
  const rem = bytes.byteLength % 4;
  if (rem === 0) return bytes;
  const out = new Uint8Array(bytes.byteLength + (4 - rem));
  out.set(bytes, 0);
  out.fill(fillByte, bytes.byteLength);
  return out;
}

export function parseGlb(raw: Uint8Array): ParsedGlb {
  if (raw.byteLength < 20) throw new Error("GLB shorter than 20 bytes");
  if (readU32LE(raw, 0) !== GLB_MAGIC) throw new Error("Invalid GLB magic");
  if (readU32LE(raw, 4) !== 2) throw new Error("Unsupported GLB version");
  if (readU32LE(raw, 8) !== raw.byteLength) throw new Error("GLB header length mismatch");

  let off = 12;
  let gltf: GltfJson | null = null;
  let bin: Uint8Array = new Uint8Array(0);
  const decoder = new TextDecoder("utf-8", { fatal: true });

  while (off < raw.byteLength) {
    if (off + 8 > raw.byteLength) throw new Error("Truncated GLB chunk header");
    const len = readU32LE(raw, off);
    const type = readU32LE(raw, off + 4);
    off += 8;
    if (off + len > raw.byteLength) throw new Error("Truncated GLB chunk body");
    const slice = raw.subarray(off, off + len);
    if (type === CHUNK_JSON) {
      const parsed: unknown = JSON.parse(decoder.decode(slice));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("GLB JSON chunk must be an object");
      }
      gltf = parsed as GltfJson;
    }
    else if (type === CHUNK_BIN) bin = slice;
    off += len;
  }
  if (!gltf) throw new Error("GLB missing JSON chunk");
  return { gltf, bin };
}

export function encodeGlb(gltf: GltfJson, bin: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const jsonBytes = pad4(encoder.encode(JSON.stringify(gltf)), 0x20);
  const binBytes = pad4(bin, 0x00);
  const total = 12 + 8 + jsonBytes.byteLength + 8 + binBytes.byteLength;
  const out = new Uint8Array(total);
  writeU32LE(out, 0, GLB_MAGIC);
  writeU32LE(out, 4, 2);
  writeU32LE(out, 8, total);
  writeU32LE(out, 12, jsonBytes.byteLength);
  writeU32LE(out, 16, CHUNK_JSON);
  out.set(jsonBytes, 20);
  const binHeader = 20 + jsonBytes.byteLength;
  writeU32LE(out, binHeader, binBytes.byteLength);
  writeU32LE(out, binHeader + 4, CHUNK_BIN);
  out.set(binBytes, binHeader + 8);
  return out;
}

/**
 * Validate a catalog GLB for Worker ingestion, promote emissiveTexture -> baseColorTexture
 * when missing so Spawn 7's `yardGlow` shader renders glowing screens instead of black,
 * and return pivot/bounds/shader metadata.
 */
/** Raise this when `prepareGlbForYard` starts to accept something it refused, so that sync tries refused assets again. */
export const YARD_RULES = 1;

export function prepareGlbForYard(raw: Uint8Array): YardInspectResult | YardSkipResult {
  if (raw.byteLength > MAX_GLB_BYTES) return { ok: false, reason: "exceeds_max_glb_bytes" };

  let parsed: ParsedGlb;
  try {
    parsed = parseGlb(raw);
  } catch (err) {
    return { ok: false, reason: `invalid_glb: ${(err as Error).message}` };
  }

  const { gltf, bin } = parsed;
  const allExts = new Set([...(gltf.extensionsUsed ?? []), ...(gltf.extensionsRequired ?? [])]);
  if (allExts.has("KHR_draco_mesh_compression") || allExts.has("EXT_meshopt_compression")) {
    return { ok: false, reason: "compressed_mesh_unsupported" };
  }
  if (
    allExts.has("EXT_texture_webp") ||
    (gltf.images ?? []).some((img) => img.mimeType === "image/webp")
  ) {
    return { ok: false, reason: "webp_requires_png_or_jpeg" };
  }
  if ((gltf.buffers ?? []).some((b) => b.uri !== undefined)) {
    return { ok: false, reason: "external_buffer_uri" };
  }
  if ((gltf.images ?? []).some((img) => img.uri !== undefined)) {
    return { ok: false, reason: "external_image_uri" };
  }

  // Promote emissiveTexture -> pbrMetallicRoughness.baseColorTexture when missing.
  let matsPatched = 0;
  const materials = (gltf.materials ?? []).map((mat) => {
    const pbr = { ...(mat.pbrMetallicRoughness ?? {}) };
    if (mat.emissiveTexture && !pbr.baseColorTexture) {
      pbr.baseColorTexture = { ...mat.emissiveTexture };
      pbr.baseColorFactor = [1, 1, 1, 1];
      matsPatched++;
      return { ...mat, pbrMetallicRoughness: pbr };
    }
    return mat;
  });
  const nextGltf: GltfJson = matsPatched > 0 ? { ...gltf, materials } : gltf;
  const finalBytes = matsPatched > 0 ? encodeGlb(nextGltf, bin) : raw;

  // Compute triangles, and the box the placed scene fills.
  const accessors = nextGltf.accessors ?? [];
  let tris = 0;

  for (const mesh of nextGltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const mode = prim.mode ?? 4;
      const pos = prim.attributes?.POSITION !== undefined ? accessors[prim.attributes.POSITION] : undefined;
      const count = prim.indices !== undefined ? accessors[prim.indices]?.count ?? 0 : pos?.count ?? 0;
      if (mode === 4) tris += Math.floor(count / 3);
      else if (mode === 5 || mode === 6) tris += Math.max(0, count - 2);
    }
  }

  let box: ReturnType<typeof sceneBounds>;
  try {
    box = sceneBounds(nextGltf, bin);
  } catch (err) {
    return { ok: false, reason: `invalid_glb: ${(err as Error).message}` };
  }
  if (!box || tris <= 0) return { ok: false, reason: "empty_geometry" };

  const { min, max } = box;
  const dx = max[0] - min[0];
  const dy = max[1] - min[1];
  const dz = max[2] - min[2];
  const h = round7(Math.max(dy, 0.001));
  const x = round7(0.5 * (min[0] + max[0]));
  const y = round7(min[1]);
  const z = round7(0.5 * (min[2] + max[2]));
  const bounds = round7(Math.max(dx, dy, dz, 0.001));

  // Build yardGlow shader arrays matching @backroom/lattice/yard/*.js convention:
  // Positive alpha = constant emissive color (roughness in alpha); negative alpha = textured emissive (-roughness).
  const yardMat: Array<[number, number, number, number]> = [];
  const yardMetal: number[] = [];
  for (const mat of materials) {
    const pbr = mat.pbrMetallicRoughness ?? {};
    const rough = clamp01(pbr.roughnessFactor ?? 0.5);
    const metal = clamp01(pbr.metallicFactor ?? 0.0);
    const strength = mat.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1;
    const ef = mat.emissiveFactor ?? [0, 0, 0];
    const hasEmissiveTex = !!mat.emissiveTexture;
    if (hasEmissiveTex) {
      yardMat.push([round6(ef[0] * strength), round6(ef[1] * strength), round6(ef[2] * strength), round6(-Math.max(0.05, rough))]);
    } else {
      yardMat.push([round6(ef[0] * strength), round6(ef[1] * strength), round6(ef[2] * strength), round6(rough)]);
    }
    yardMetal.push(round4(metal));
  }
  if (yardMat.length === 0) {
    yardMat.push([0, 0, 0, 0.5]);
    yardMetal.push(0);
  }

  return { ok: true, bytes: finalBytes, matsPatched, tris, x, y, z, h, bounds, yardMat, yardMetal };
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const round7 = (n: number) => Math.round(n * 1e7) / 1e7 + 0;
const clamp01 = (n: number) => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));

export function renderYardJs(assetId: string, cdnPath: string, info: YardInspectResult): string {
  const safeName = assetId.replace(/[^a-zA-Z0-9_]/g, "_");
  const vecs = info.yardMat
    .map(([r, g, b, a]) => `vec4f(${r.toFixed(6)},${g.toFixed(6)},${b.toFixed(6)},${a.toFixed(6)})`)
    .join(",");
  const metals = info.yardMetal.map((m) => m.toFixed(4)).join(",");
  return (
    `export const schema='bool',local=true,bounds=${info.bounds}\n` +
    `export const model='${cdnPath}'\n` +
    `import {finish} from '../yardGlow.js'\n` +
    `export const shader=\`const c12${safeName}A=array(${vecs}); const c12${safeName}B=array(${metals});\n` +
    `\`+finish.replace("yardMat","c12${safeName}A").replace("yardMetal","c12${safeName}B")\n`
  );
}

export interface YardIndexEntry {
  bytes: number;
  role: "part" | "shell" | "exterior";
  models: Array<{
    prop: string;
    path: string;
    x: number;
    y: number;
    z: number;
    h: number;
    tris: number;
  }>;
}

export function parseYardIndex(source: string): Record<string, YardIndexEntry> {
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("yardIndex.js missing object literal");
  return JSON.parse(source.slice(start, end + 1)) as Record<string, YardIndexEntry>;
}

export function formatYardIndex(index: Record<string, YardIndexEntry>): string {
  return (
    "// Immutable bridge SHA-256 -> game GLB conversions (embedded PNG/JPEG).\n" +
    "// Local pivot relative to normalized model bottom centre, in original metres.\n" +
    "export const yardIndex=" +
    JSON.stringify(index, null, 1) +
    "\n"
  );
}
