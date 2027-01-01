#!/usr/bin/env node
// Validate the Lattice shared asset catalog, examples, and contributor proposals.
// Zero dependencies (Node.js 24+).
//
//   node lattice/check.mjs                    # catalog + examples + proposals
//   node lattice/check.mjs DIR...             # specific proposal directories
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENVELOPE as ROOM_ENVELOPE, SHAPES } from "../protocol/spawn-backend/src/lattice-build.mjs";
import { sceneBounds } from "./glb-bounds.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const MAX_GLB_BYTES = 6 * 1024 * 1024;
export const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MIN_PREVIEW_WIDTH = 640;
export const MAX_PART_TRIS = 10_000;
export const MAX_ROOM_TRIS = 30_000;

// Same envelope and stock pieces as the server. A proposed prop may be at most 12 m long.
export const ENVELOPE = { ...ROOM_ENVELOPE, max_dimension: 12 };
export const LATTICE_SHAPES = new Set(SHAPES);

export const ALLOWED_LICENSES = new Set(["CC0-1.0", "MIT", "Apache-2.0", "Original"]);
export const ALLOWED_TARGET_KINDS = new Set(["platform_room", "community_room", "shared_catalog"]);
export const ALLOWED_ROLES = new Set(["part", "shell", "exterior"]);
export const ALLOWED_USES = new Set(["maker_room", "shared_catalog", "platform_room"]);
export const DISALLOWED_EXTENSIONS = new Set([
  "KHR_draco_mesh_compression",
  "EXT_meshopt_compression",
  "EXT_texture_webp",
]);
export const REQUIRED_PREVIEWS = ["preview_front.png", "preview_3q.png"];

const PROPOSAL_ID = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const ASSET_ID = /^[a-z0-9_]{3,64}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_REL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

const FORBIDDEN_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/\bsk[-_](?:live_|proj_|test_)?[A-Za-z0-9_-]{20,}/, "API key"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS key"],
  [/[a-f0-9]{32}\.r2\.cloudflarestorage\.com/i, "R2 endpoint"],
  [/\broom_[0-9a-f]{32}\b/, "private room ID"],
  [/\bowner_[0-9a-f]{16,}\b/, "private owner ID"],
  [/\bhttps?:\/\/(?!github\.com\/Spawn-Backrooms\/|polyhaven\.com\/|(?:spawnbackrooms\.com|www\.spawn\.co)(?::\d+)?(?=[/?#\s]|$))/i, "unapproved external URL"],
];

/** Strict JSON parser rejecting duplicate object keys at any depth. */
export function parseStrictJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (top.keys.has(key)) throw new Error(`duplicate key "${key}"`);
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === "{") stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === "[") stack.push({ object: false });
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

async function readRegularFile(path, maxBytes) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`symbolic link not allowed: ${path}`);
  if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
  if (info.size > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes: ${path}`);
  const fh = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await fh.read(buf, offset, info.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await fh.close();
  }
}

function scanStrings(node, path, errors) {
  if (typeof node === "string") {
    for (const [pattern, label] of FORBIDDEN_PATTERNS) {
      if (pattern.test(node)) errors.push(`${path}: contains ${label}`);
    }
  } else if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) scanStrings(node[i], `${path}[${i}]`, errors);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      const before = errors.length;
      scanStrings(k, `${path}.<key>`, errors);
      // Keep forbidden keys out of diagnostics for nested values.
      const field = errors.length === before ? k : "<key>";
      scanStrings(v, `${path}.${field}`, errors);
    }
  }
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Pure-Node GLB v2 inspector.
 * Verifies header, embedded-only buffers/images, disallowed extensions,
 * actual triangle count, and aggregate POSITION bounding box.
 */
export function inspectGlb(buffer) {
  if (buffer.byteLength < 20) throw new Error("GLB is shorter than 20 bytes");
  const magic = buffer.readUInt32LE(0);
  if (magic !== 0x46546c67) throw new Error("invalid GLB magic (expected glTF)");
  const version = buffer.readUInt32LE(4);
  if (version !== 2) throw new Error(`unsupported GLB version ${version} (expected 2)`);
  const totalLength = buffer.readUInt32LE(8);
  if (totalLength !== buffer.byteLength) {
    throw new Error(`GLB header length ${totalLength} does not match file size ${buffer.byteLength}`);
  }

  let offset = 12;
  let gltf = null;
  let bin = new Uint8Array(0);
  // GLB 2.0: chunk 0 must be the single JSON chunk (decoding to a non-null, non-array object), at most one BIN
  // chunk may follow directly at chunk 1, and every chunk is 4-byte aligned.
  for (let index = 0; offset < buffer.byteLength; index++) {
    if (offset + 8 > buffer.byteLength) throw new Error("truncated GLB chunk header");
    const chunkLength = buffer.readUInt32LE(offset);
    const chunkType = buffer.readUInt32LE(offset + 4);
    offset += 8;
    if (offset + chunkLength > buffer.byteLength) throw new Error("truncated GLB chunk body");
    if (chunkLength % 4 !== 0) throw new Error(`GLB chunk ${index} length ${chunkLength} is not 4-byte aligned`);
    if (index === 0 && chunkType !== 0x4e4f534a) throw new Error("GLB first chunk must be the JSON chunk");
    if (chunkType === 0x4e4f534a) {
      if (index !== 0) throw new Error("duplicate JSON chunk in GLB");
      const text = utf8.decode(buffer.subarray(offset, offset + chunkLength));
      const parsed = parseStrictJson(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("GLB JSON chunk root must be an object");
      }
      gltf = parsed;
    } else if (chunkType === 0x004e4942) {
      if (index !== 1) throw new Error("GLB BIN chunk must directly follow the JSON chunk, at most once");
      bin = buffer.subarray(offset, offset + chunkLength);
    }
    offset += chunkLength;
  }
  if (!gltf) throw new Error("GLB is missing JSON chunk");

  for (const field of ["extensionsUsed", "extensionsRequired"]) {
    const exts = gltf[field];
    if (Array.isArray(exts)) {
      for (const ext of exts) {
        if (DISALLOWED_EXTENSIONS.has(ext)) throw new Error(`disallowed GLB extension: ${ext}`);
      }
    }
  }

  if (Array.isArray(gltf.buffers)) {
    for (let i = 0; i < gltf.buffers.length; i++) {
      if (gltf.buffers[i]?.uri !== undefined) {
        throw new Error(`buffers[${i}] uses an external URI (embedded GLB binary chunk only)`);
      }
    }
  }
  if (Array.isArray(gltf.images)) {
    for (let i = 0; i < gltf.images.length; i++) {
      const img = gltf.images[i];
      if (img?.uri !== undefined) {
        throw new Error(`images[${i}] uses an external URI (embedded bufferView only)`);
      }
      if (img?.mimeType !== undefined) {
        if (img.mimeType === "image/webp") {
          throw new Error(`images[${i}] uses image/webp; Spawn 7 requires embedded image/png or image/jpeg textures`);
        }
        if (img.mimeType !== "image/png" && img.mimeType !== "image/jpeg") {
          throw new Error(`images[${i}] has unsupported mimeType "${img.mimeType}"; Spawn 7 requires embedded image/png or image/jpeg textures`);
        }
      }
    }
  }

  if (Array.isArray(gltf.materials)) {
    for (let i = 0; i < gltf.materials.length; i++) {
      const mat = gltf.materials[i];
      const pbr = mat?.pbrMetallicRoughness;
      if (mat?.emissiveTexture) {
        const bcf = Array.isArray(pbr?.baseColorFactor) ? pbr.baseColorFactor : [1, 1, 1, 1];
        const maxRgb = Math.max(Number(bcf[0] ?? 1), Number(bcf[1] ?? 1), Number(bcf[2] ?? 1));
        if (maxRgb < 0.05) {
          const missingTexture = pbr?.baseColorTexture ? "" : " without baseColorTexture";
          throw new Error(
            `materials[${i}] sets emissiveTexture${missingTexture} on a dark baseColorFactor; Spawn 7 renders dark emissive materials black — place the texture on both baseColorTexture (white baseColorFactor) and emissiveTexture`,
          );
        }
      }
    }
  }

  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : [];
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  let tris = 0;

  for (const mesh of meshes) {
    for (const prim of Array.isArray(mesh?.primitives) ? mesh.primitives : []) {
      const mode = prim.mode ?? 4;
      const posIdx = prim.attributes?.POSITION;
      const pos = Number.isInteger(posIdx) ? accessors[posIdx] : null;
      const count = prim.indices !== undefined && Number.isInteger(prim.indices)
        ? accessors[prim.indices]?.count ?? 0
        : pos?.count ?? 0;
      if (mode === 4) tris += Math.floor(count / 3);
      else if (mode === 5 || mode === 6) tris += Math.max(0, count - 2);
    }
  }

  const { min, max } = sceneBounds(gltf, bin) ?? { min: [0, 0, 0], max: [0, 0, 0] };
  return { tris, size_m: max.map((n, axis) => n - min[axis]), min, max, meshes: meshes.length };
}

/** Pure-Node PNG/JPEG header parser returning { format, width, height }. */
export function inspectPreviewImage(buffer) {
  const isPng =
    buffer.byteLength >= 24 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a &&
    buffer.toString("ascii", 12, 16) === "IHDR";
  if (isPng) {
    return { format: "png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }

  if (buffer.byteLength >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buffer.byteLength) {
      if (buffer[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buffer[i + 1];
      // JPEG permits extra 0xff fill bytes before a marker.
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      if (i + 4 > buffer.byteLength) break;
      const len = buffer.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buffer.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && len >= 7) {
        return { format: "jpeg", height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    throw new Error("JPEG image missing SOF frame header");
  }

  throw new Error("preview must be a valid PNG or JPEG image");
}

function checkPlacementEnvelope(placement, sizeM, at, errors) {
  if (!Array.isArray(placement) || placement.length !== 4 || !placement.every(isFiniteNumber)) {
    errors.push(`${at}.placement must be [x, y, z, yaw] finite numbers`);
    return;
  }
  const [x, y, z, yaw] = placement;
  const [w, h, d] = sizeM;
  // Match placementErrors in lattice-build.mjs at the room boundaries.
  const slack = 1e-9;
  if (y < 0 || y + h > ENVELOPE.max_y + slack) {
    errors.push(`${at}.placement Y range [${y.toFixed(2)}, ${(y + h).toFixed(2)}] exceeds C12 ceiling ${ENVELOPE.max_y}m`);
  }
  // Reduce full turns before multiplying so even finite yaw values cannot overflow.
  const rad = ((yaw % 360) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const hx = w / 2;
  const hz = d / 2;
  const corners = [
    [-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz],
  ].map(([cx, cz]) => [x + cx * cos + cz * sin, z - cx * sin + cz * cos]);

  for (const [cx, cz] of corners) {
    if (Math.abs(cx) > ENVELOPE.half_x + slack || Math.abs(cz) > ENVELOPE.half_z + slack) {
      errors.push(`${at}.placement rotated footprint exceeds C12 envelope (±${ENVELOPE.half_x}, ±${ENVELOPE.half_z})`);
      break;
    }
  }
  // The server's rule: a footprint that overlaps |x| < entrance_half_x, reaches past
  // z = entrance_front_z and sits in the band entrance_top_above < height < entrance_bottom_below
  // blocks the entrance.
  const rhx = Math.max(...corners.map(([cx]) => Math.abs(cx - x)));
  const rhz = Math.max(...corners.map(([, cz]) => Math.abs(cz - z)));
  const blocksEntrance =
    y < ENVELOPE.entrance_bottom_below &&
    y + h > ENVELOPE.entrance_top_above &&
    x - rhx < ENVELOPE.entrance_half_x &&
    x + rhx > -ENVELOPE.entrance_half_x &&
    z + rhz > ENVELOPE.entrance_front_z + slack;
  if (blocksEntrance) {
    errors.push(`${at}.placement rotated footprint intrudes on entrance lane (|x| < ${ENVELOPE.entrance_half_x}, front edge past z ${ENVELOPE.entrance_front_z}, height ${ENVELOPE.entrance_top_above}-${ENVELOPE.entrance_bottom_below}m)`);
  }
}

export async function validateSharedCatalog(catalogPath = join(here, "catalog/shared-assets.v1.json")) {
  const errors = [];
  let data;
  try {
    const raw = await readRegularFile(catalogPath, 1024 * 1024);
    data = parseStrictJson(utf8.decode(raw));
  } catch (err) {
    return [`${catalogPath}: ${err.message}`];
  }
  if (!data || typeof data !== "object" || data.schema_version !== "spawn.lattice.shared-catalog.v1") {
    errors.push(`${catalogPath}: schema_version must be "spawn.lattice.shared-catalog.v1"`);
  }
  if (!Array.isArray(data?.assets)) {
    errors.push(`${catalogPath}: assets must be an array`);
    return errors;
  }
  scanStrings(data, catalogPath, errors);
  const ids = new Set();
  const hashes = new Set();
  for (let i = 0; i < data.assets.length; i++) {
    const a = data.assets[i];
    const at = `${catalogPath}:assets[${i}]`;
    if (!a || typeof a !== "object") {
      errors.push(`${at} must be an object`);
      continue;
    }
    if (typeof a.id !== "string" || !ASSET_ID.test(a.id) || ids.has(a.id)) errors.push(`${at}.id must be unique [a-z0-9_]{3,64}`);
    if (typeof a.sha256 !== "string" || !SHA256_HEX.test(a.sha256) || hashes.has(a.sha256)) errors.push(`${at}.sha256 must be unique lower-case hex`);
    ids.add(a.id);
    hashes.add(a.sha256);
    if (a.use !== "shared_catalog") errors.push(`${at}.use must be "shared_catalog"`);
    if (a.room_id !== "shared") errors.push(`${at}.room_id must be "shared"`);
    if (!ALLOWED_ROLES.has(a.role)) errors.push(`${at}.role must be part, shell, or exterior`);
    if (a.role === "part" && !LATTICE_SHAPES.has(a.fallback_shape)) errors.push(`${at}.fallback_shape must be a valid stock shape`);
    if ((a.role === "shell" || a.role === "exterior") && a.fallback_shape !== null) errors.push(`${at}.fallback_shape must be null for ${a.role}`);
    if (!Number.isInteger(a.bytes) || a.bytes <= 0 || a.bytes > MAX_GLB_BYTES) errors.push(`${at}.bytes out of range`);
    const budget = a.role === "part" ? MAX_PART_TRIS : MAX_ROOM_TRIS;
    if (!Number.isInteger(a.tris) || a.tris <= 0 || a.tris > budget) errors.push(`${at}.tris exceeds ${budget}`);
    if (!ALLOWED_LICENSES.has(a.license)) errors.push(`${at}.license must be one of ${[...ALLOWED_LICENSES].join(", ")}`);
  }
  return errors;
}

export async function validateProposalDir(dirPath) {
  const errors = [];
  const label = basename(dirPath);
  const dirInfo = await lstat(dirPath).catch(() => null);
  if (!dirInfo) return [`${label}: directory does not exist`];
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [`${label}: must be a regular directory (not a symlink)`];

  const proposalPath = join(dirPath, "proposal.json");
  let proposal;
  try {
    const raw = await readRegularFile(proposalPath, 256 * 1024);
    proposal = parseStrictJson(utf8.decode(raw));
  } catch (err) {
    return [`${label}/proposal.json: ${err.message}`];
  }

  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
    return [`${label}/proposal.json: root must be a JSON object`];
  }
  scanStrings(proposal, `${label}/proposal.json`, errors);

  if (proposal.schema_version !== "spawn.lattice.proposal.v1") {
    errors.push(`${label}: schema_version must be "spawn.lattice.proposal.v1"`);
  }
  if (typeof proposal.id !== "string" || !PROPOSAL_ID.test(proposal.id) || proposal.id !== label) {
    errors.push(`${label}: id must match directory name and match ${PROPOSAL_ID}`);
  }
  if (typeof proposal.title !== "string" || proposal.title.trim().length < 3 || proposal.title.length > 120) {
    errors.push(`${label}: title must be 3-120 characters`);
  }
  if (typeof proposal.author !== "string" || proposal.author.trim().length < 2 || proposal.author.length > 80) {
    errors.push(`${label}: author must be 2-80 characters`);
  }
  if (typeof proposal.summary !== "string" || proposal.summary.trim().length < 10 || proposal.summary.length > 1000) {
    errors.push(`${label}: summary must be 10-1000 characters`);
  }

  const target = proposal.target;
  if (!target || typeof target !== "object") {
    errors.push(`${label}: target object is required`);
  } else {
    if (!ALLOWED_TARGET_KINDS.has(target.kind)) {
      errors.push(`${label}: target.kind must be platform_room, community_room, or shared_catalog`);
    }
    if (typeof target.room_id !== "string" || !ROOM_ID.test(target.room_id)) {
      errors.push(`${label}: target.room_id must match ${ROOM_ID}`);
    }
  }

  if (!Array.isArray(proposal.assets) || proposal.assets.length === 0) {
    errors.push(`${label}: assets must be a non-empty array`);
    return errors;
  }

  const seenIds = new Set();
  for (let i = 0; i < proposal.assets.length; i++) {
    const asset = proposal.assets[i];
    const at = `${label}:assets[${i}]`;
    if (!asset || typeof asset !== "object") {
      errors.push(`${at} must be an object`);
      continue;
    }
    if (typeof asset.id !== "string" || !ASSET_ID.test(asset.id) || seenIds.has(asset.id)) {
      errors.push(`${at}.id must be unique [a-z0-9_]{3,64}`);
    } else {
      seenIds.add(asset.id);
    }
    if (typeof asset.name !== "string" || asset.name.trim().length < 2 || asset.name.length > 100) {
      errors.push(`${at}.name must be 2-100 characters`);
    }
    if (!ALLOWED_ROLES.has(asset.role)) {
      errors.push(`${at}.role must be part, shell, or exterior`);
    }
    if (!ALLOWED_USES.has(asset.use)) {
      errors.push(`${at}.use must be maker_room, shared_catalog, or platform_room`);
    }
    if (asset.role === "part") {
      if (!LATTICE_SHAPES.has(asset.fallback_shape)) {
        errors.push(`${at}.fallback_shape must be a valid LATTICE_SHAPES value`);
      }
    } else if (asset.fallback_shape !== null) {
      errors.push(`${at}.fallback_shape must be null for ${asset.role}`);
    }
    if (!ALLOWED_LICENSES.has(asset.license)) {
      errors.push(`${at}.license must be one of ${[...ALLOWED_LICENSES].join(", ")}`);
    }
    if (typeof asset.source !== "string" || asset.source.trim().length < 3 || asset.source.length > 240) {
      errors.push(`${at}.source must describe provenance (3-240 chars)`);
    }
    if (!Array.isArray(asset.tags) || asset.tags.length === 0 || !asset.tags.every((t) => typeof t === "string" && t.length > 0)) {
      errors.push(`${at}.tags must be a non-empty array of strings`);
    }
    const validSize =
      Array.isArray(asset.size_m) &&
      asset.size_m.length === 3 &&
      asset.size_m.every((n) => isFiniteNumber(n) && n > 0);
    if (!validSize) {
      errors.push(`${at}.size_m must be [x, y, z] positive finite numbers`);
    } else if (asset.role === "part" && asset.size_m.some((n) => n > ENVELOPE.max_dimension)) {
      errors.push(`${at}.size_m exceeds max part dimension ${ENVELOPE.max_dimension}m`);
    }

    if (typeof asset.file !== "string" || !SAFE_REL_FILE.test(asset.file) || !asset.file.endsWith(".glb")) {
      errors.push(`${at}.file must be a relative .glb filename without path separators`);
    } else {
      try {
        const glbBuf = await readRegularFile(join(dirPath, asset.file), MAX_GLB_BYTES);
        const actualSha = createHash("sha256").update(glbBuf).digest("hex");
        if (glbBuf.byteLength !== asset.bytes) {
          errors.push(`${at}.bytes (${asset.bytes}) does not match ${asset.file} (${glbBuf.byteLength})`);
        }
        if (actualSha !== asset.sha256) {
          errors.push(`${at}.sha256 does not match ${asset.file} (${actualSha})`);
        }
        const info = inspectGlb(glbBuf);
        const budget = asset.role === "part" ? MAX_PART_TRIS : MAX_ROOM_TRIS;
        if (info.tris <= 0) errors.push(`${at}: GLB has no triangles`);
        if (info.tris > budget) errors.push(`${at}: GLB has ${info.tris} tris, exceeding ${asset.role} budget ${budget}`);
        if (info.tris !== asset.tris) errors.push(`${at}.tris (${asset.tris}) does not match GLB (${info.tris})`);
        if (validSize) {
          for (let axis = 0; axis < 3; axis++) {
            const tol = Math.max(0.05, asset.size_m[axis] * 0.05);
            if (Math.abs(info.size_m[axis] - asset.size_m[axis]) > tol) {
              const axisName = ["x", "y", "z"][axis];
              errors.push(`${at}.size_m[${axisName}] (${asset.size_m[axis]}) does not match GLB bbox (${info.size_m[axis].toFixed(3)})`);
            }
          }
        }
      } catch (err) {
        errors.push(`${at} (${asset.file}): ${err.message}`);
      }
    }

    if (asset.placement !== undefined) {
      if (validSize && asset.role === "part" && (target?.kind === "community_room" || target?.kind === "shared_catalog")) {
        checkPlacementEnvelope(asset.placement, asset.size_m, at, errors);
      } else if (!Array.isArray(asset.placement) || asset.placement.length !== 4 || !asset.placement.every(isFiniteNumber)) {
        errors.push(`${at}.placement must be [x, y, z, yaw] finite numbers`);
      }
    }

    if (!Array.isArray(asset.previews)) {
      errors.push(`${at}.previews must list ${REQUIRED_PREVIEWS.join(" and ")}`);
    } else {
      for (const req of REQUIRED_PREVIEWS) {
        if (!asset.previews.includes(req)) {
          errors.push(`${at}.previews must include "${req}"`);
          continue;
        }
        try {
          const imgBuf = await readRegularFile(join(dirPath, req), MAX_PREVIEW_BYTES);
          const img = inspectPreviewImage(imgBuf);
          if (img.width < MIN_PREVIEW_WIDTH) {
            errors.push(`${at}: ${req} width ${img.width}px is below minimum ${MIN_PREVIEW_WIDTH}px`);
          }
        } catch (err) {
          errors.push(`${at}: ${req}: ${err.message}`);
        }
      }
    }
  }

  return errors;
}

async function listProposalDirs(parentDir) {
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
  const dirs = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory() || entry.isSymbolicLink()) dirs.push(join(parentDir, entry.name));
  }
  return dirs.sort();
}

async function main(argv) {
  const errors = [];
  let proposalDirs = [];
  if (argv.length > 0) {
    proposalDirs = argv.map((p) => resolve(p));
  } else {
    errors.push(...(await validateSharedCatalog()));
    const examples = await listProposalDirs(join(here, "examples"));
    const proposals = await listProposalDirs(join(here, "proposals"));
    proposalDirs = [...examples, ...proposals];
  }

  for (const dir of proposalDirs) {
    errors.push(...(await validateProposalDir(dir)));
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`✗ ${err}`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ Lattice shared catalog and ${proposalDirs.length} proposal(s) are valid.`);
}

const isEntry = process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  await main(process.argv.slice(2));
}
