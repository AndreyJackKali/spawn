import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  inspectGlb,
  inspectPreviewImage,
  MAX_GLB_BYTES,
  validateProposalDir,
  validateSharedCatalog,
} from "./check.mjs";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function makeGlb({
  size = [2, 0.5, 0.6],
  tris = 12,
  bufferUri,
  imageUri,
  imageMimeType,
  extensionsUsed,
  extensionsRequired,
  materials,
} = {}) {
  const [sx, sy, sz] = size;
  const hx = sx / 2;
  const hz = sz / 2;
  const positions = new Float32Array([
    -hx, 0, -hz, hx, 0, -hz, hx, sy, -hz, -hx, sy, -hz,
    -hx, 0, hz, hx, 0, hz, hx, sy, hz, -hx, sy, hz,
  ]);
  const indices = new Uint16Array(tris * 3);
  for (let i = 0; i < indices.length; i++) indices[i] = i % 8;
  const posBytes = Buffer.from(positions.buffer);
  const idxBytes = Buffer.from(indices.buffer);
  const pad = (idxBytes.byteLength % 4) ? 4 - (idxBytes.byteLength % 4) : 0;
  const binRaw = Buffer.concat([posBytes, idxBytes, Buffer.alloc(pad)]);

  const gltf = {
    asset: { version: "2.0" },
    ...(extensionsUsed ? { extensionsUsed } : {}),
    ...(extensionsRequired ? { extensionsRequired } : {}),
    buffers: [bufferUri ? { byteLength: binRaw.byteLength, uri: bufferUri } : { byteLength: binRaw.byteLength }],
    ...(imageUri ? { images: [{ uri: imageUri }] } : imageMimeType ? { images: [{ bufferView: 0, mimeType: imageMimeType }] } : {}),
    ...(materials ? { materials } : {}),
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength, target: 34962 },
      { buffer: 0, byteOffset: posBytes.byteLength, byteLength: idxBytes.byteLength, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0, componentType: 5126, count: 8, type: "VEC3",
        min: [-hx, 0, -hz], max: [hx, sy, hz],
      },
      { bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
  };
  let jsonBuf = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonBuf.byteLength % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const total = 12 + 8 + jsonBuf.byteLength + 8 + binRaw.byteLength;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonBuf.byteLength, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(binRaw.byteLength, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jh, jsonBuf, bh, binRaw]);
}

async function createTempProposal(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "lattice-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = overrides.id ?? "test-bench";
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  const glb = overrides.glb ?? makeGlb();
  const sha = createHash("sha256").update(glb).digest("hex");
  await writeFile(join(dir, "bench.glb"), glb);
  const png = overrides.png ?? makePng(640, 360);
  if (!overrides.skipFront) await writeFile(join(dir, "preview_front.png"), png);
  if (!overrides.skip3q) await writeFile(join(dir, "preview_3q.png"), png);

  const proposal = {
    schema_version: "spawn.lattice.proposal.v1",
    id,
    title: "Test studio bench",
    target: { kind: "shared_catalog", room_id: "shared" },
    author: "contributor",
    summary: "Minimal valid bench prop used in automated checker tests.",
    assets: [
      {
        id: "test_bench_v1",
        name: "Test bench",
        role: "part",
        use: "shared_catalog",
        fallback_shape: "bench",
        file: "bench.glb",
        sha256: sha,
        bytes: glb.byteLength,
        tris: 12,
        size_m: [2, 0.5, 0.6],
        placement: [0, 0, 0, 0],
        license: "CC0-1.0",
        source: "synthetic test fixture",
        tags: ["bench", "test"],
        previews: ["preview_front.png", "preview_3q.png"],
        ...(overrides.asset ?? {}),
      },
    ],
    ...(overrides.proposal ?? {}),
  };
  const jsonText = overrides.rawJson ?? JSON.stringify(proposal, null, 2);
  await writeFile(join(dir, "proposal.json"), jsonText);
  return { root, dir, proposal };
}

test("shared catalog and bundled example proposal pass validation", async () => {
  assert.deepEqual(await validateSharedCatalog(), []);
  assert.deepEqual(await validateProposalDir(new URL("./examples/002-bench-example", import.meta.url).pathname), []);
});

test("rejects URLs with an approved host as a prefix or username", async (t) => {
  const { dir } = await createTempProposal(t, {
    proposal: {
      "https://spawnbackrooms.com.evil.example/x": 1,
      links: [
        "https://spawnbackrooms.com@evil.example/a",
        "https://www.spawn.co@evil.example/",
        "https://www.spawn.co.evil.example/",
      ],
    },
  });
  assert.deepEqual(await validateProposalDir(dir), [
    "test-bench/proposal.json.<key>: contains unapproved external URL",
    "test-bench/proposal.json.links[0]: contains unapproved external URL",
    "test-bench/proposal.json.links[1]: contains unapproved external URL",
    "test-bench/proposal.json.links[2]: contains unapproved external URL",
  ]);
});

test("accepts approved URLs in proposal metadata", async (t) => {
  const { dir } = await createTempProposal(t, {
    proposal: {
      links: [
        "https://github.com/Spawn-Backrooms/spawn",
        "https://polyhaven.com/a",
        "https://spawnbackrooms.com",
        "https://spawnbackrooms.com/path",
        "https://www.spawn.co/path",
        "https://www.spawn.co:443?view=1",
        "See https://spawnbackrooms.com for details",
        "https://www.spawn.co#about",
      ],
    },
  });
  assert.deepEqual(await validateProposalDir(dir), []);
});

test("valid temporary proposal passes all checks", async (t) => {
  const { dir } = await createTempProposal(t);
  assert.deepEqual(await validateProposalDir(dir), []);
});

test("rejects unapproved URLs in proposal keys", async (t) => {
  const { dir } = await createTempProposal(t, { proposal: { "https://example.invalid/x": 1 } });
  assert.deepEqual(await validateProposalDir(dir), [
    "test-bench/proposal.json.<key>: contains unapproved external URL",
  ]);
});

test("shared catalog requires string asset IDs and hashes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lattice-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "catalog.json");
  const asset = {
    use: "shared_catalog", room_id: "shared", role: "shell", fallback_shape: null,
    bytes: 128, tris: 1, license: "CC0-1.0",
  };
  await writeFile(path, JSON.stringify({
    schema_version: "spawn.lattice.shared-catalog.v1",
    assets: [
      { ...asset, sha256: "a".repeat(64) },
      { ...asset, id: null, sha256: "b".repeat(64) },
      { ...asset, id: 123, sha256: "c".repeat(64) },
      { ...asset, id: ["bench"], sha256: "d".repeat(64) },
      { ...asset, id: "chair", sha256: ["e".repeat(64)] },
      { ...asset, id: "123", sha256: "f".repeat(64) },
      { ...asset, id: "bench", sha256: "e".repeat(64) },
    ],
  }));
  assert.deepEqual(await validateSharedCatalog(path), [
    ...[0, 1, 2, 3].map(i => `${path}:assets[${i}].id must be unique [a-z0-9_]{3,64}`),
    `${path}:assets[4].sha256 must be unique lower-case hex`,
  ]);
});

test("rejects nested catalog keys without echoing them in child errors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lattice-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "catalog.json");
  const key = "sk_test_" + "x".repeat(24);
  await writeFile(path, JSON.stringify({
    schema_version: "spawn.lattice.shared-catalog.v1",
    assets: [],
    metadata: [{ [key]: { link: "https://example.invalid/x" } }],
  }));
  assert.deepEqual(await validateSharedCatalog(path), [
    `${path}.metadata[0].<key>: contains API key`,
    `${path}.metadata[0].<key>.link: contains unapproved external URL`,
  ]);
});

test("rejects duplicate JSON keys", async (t) => {
  const { dir } = await createTempProposal(t, {
    rawJson: '{"schema_version":"spawn.lattice.proposal.v1","id":"test-bench","id":"other"}',
  });
  const errors = await validateProposalDir(dir);
  assert.ok(errors.some((e) => /duplicate key/.test(e)));
});

test("rejects disallowed license", async (t) => {
  const { dir } = await createTempProposal(t, { asset: { license: "All-Rights-Reserved" } });
  const errors = await validateProposalDir(dir);
  assert.ok(errors.some((e) => /license/.test(e)));
});

test("rejects bad GLB magic, SHA-256 mismatch, and byte mismatch", async (t) => {
  const badMagic = await createTempProposal(t, { glb: Buffer.from("not-a-glb-file-at-all") });
  assert.ok((await validateProposalDir(badMagic.dir)).some((e) => /GLB magic/.test(e)));

  const badSha = await createTempProposal(t, { asset: { sha256: "0".repeat(64) } });
  assert.ok((await validateProposalDir(badSha.dir)).some((e) => /sha256/.test(e)));

  const badBytes = await createTempProposal(t, { asset: { bytes: 999 } });
  assert.ok((await validateProposalDir(badBytes.dir)).some((e) => /bytes/.test(e)));
});

test("rejects triangle budget exceeded and external URIs", async (t) => {
  const overBudget = await createTempProposal(t, {
    glb: makeGlb({ tris: 10_001 }),
    asset: { tris: 10_001 },
  });
  assert.ok((await validateProposalDir(overBudget.dir)).some((e) => /budget/.test(e)));

  const extBuf = await createTempProposal(t, { glb: makeGlb({ bufferUri: "external.bin" }) });
  assert.ok((await validateProposalDir(extBuf.dir)).some((e) => /external URI/.test(e)));

  const extImg = await createTempProposal(t, { glb: makeGlb({ imageUri: "https://example.com/tex.png" }) });
  assert.ok((await validateProposalDir(extImg.dir)).some((e) => /external URI/.test(e)));

  const draco = await createTempProposal(t, { glb: makeGlb({ extensionsRequired: ["KHR_draco_mesh_compression"] }) });
  assert.ok((await validateProposalDir(draco.dir)).some((e) => /KHR_draco_mesh_compression/.test(e)));
});

test("invalid size does not hide independent asset errors", async (t) => {
  const missing = await createTempProposal(t, {
    asset: { size_m: [0, 0, 0], file: "missing.glb", placement: [0] },
    skip3q: true,
  });
  const errors = await validateProposalDir(missing.dir);
  for (const pattern of [/\.size_m must/, /missing\.glb/, /\.placement must/, /preview_3q\.png/]) {
    assert.ok(errors.some((e) => pattern.test(e)), String(pattern));
  }

  const badHash = await createTempProposal(t, { asset: { size_m: null, sha256: "0".repeat(64) } });
  const diagnostics = await validateProposalDir(badHash.dir);
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics.some((e) => /\.size_m must/.test(e)));
  assert.ok(diagnostics.some((e) => /\.sha256 does not match/.test(e)));
});

test("rejects bounding box mismatch and C12 envelope / entrance lane violations", async (t) => {
  const badBbox = await createTempProposal(t, { asset: { size_m: [4, 0.5, 0.6] } });
  assert.ok((await validateProposalDir(badBbox.dir)).some((e) => /size_m\[x\]/.test(e)));

  const outEnvelope = await createTempProposal(t, { asset: { placement: [8.5, 0, 0, 0] } });
  assert.ok((await validateProposalDir(outEnvelope.dir)).some((e) => /envelope/.test(e)));

  const doorBlock = await createTempProposal(t, { asset: { placement: [0, 0, 4.8, 0] } });
  assert.ok((await validateProposalDir(doorBlock.dir)).some((e) => /entrance lane/.test(e)));

  // Same lane as the server: front edge past z 3.88 blocks, even where the old 4.2 rule passed.
  const nearDoor = await createTempProposal(t, { asset: { placement: [0, 0, 3.6, 0] } });
  assert.ok((await validateProposalDir(nearDoor.dir)).some((e) => /entrance lane/.test(e)));

  // A ceiling piece wholly above 3.5 m and a part clear of |x| < 1.58 leave the lane open.
  const ceiling = await createTempProposal(t, { asset: { placement: [0, 3.6, 4.8, 0] } });
  assert.ok(!(await validateProposalDir(ceiling.dir)).some((e) => /entrance lane/.test(e)));
  const beside = await createTempProposal(t, { asset: { placement: [2.7, 0, 4.8, 0] } });
  assert.ok(!(await validateProposalDir(beside.dir)).some((e) => /entrance lane/.test(e)));
});

test("C12 placement tolerates rounding at the walls and ceiling", async (t) => {
  const size = [2, 0.5, 1.12];
  const place = async (y, z) => {
    const { dir } = await createTempProposal(t, {
      glb: makeGlb({ size }), asset: { size_m: size, placement: [0, y, z, 0] },
    });
    return validateProposalDir(dir);
  };
  // The rear edge is exactly -6.54 m, but -5.98 - 1.12 / 2 rounds down.
  assert.deepEqual(await place(0, -5.98), []);
  assert.deepEqual(await place(5.2 + 5e-10, 0), []);
  assert.ok((await place(0, -5.981)).some((e) => /exceeds C12 envelope/.test(e)));
  assert.ok((await place(5.201, 0)).some((e) => /exceeds C12 ceiling/.test(e)));
});

test("checks rotated footprints even for very large finite yaw", async (t) => {
  const yaw = Number.MAX_VALUE;
  // At 128 degrees the bench extends ~0.85m along X and ~0.97m along Z.
  const inside = await createTempProposal(t, { asset: { placement: [7.7, 0, 0, yaw] } });
  assert.deepEqual(await validateProposalDir(inside.dir), []);

  // The same center is outside at zero rotation, even after many full turns.
  const fullTurns = 360 * 2 ** 52;
  const unrotated = await createTempProposal(t, { asset: { placement: [7.7, 0, 0, fullTurns] } });
  assert.ok((await validateProposalDir(unrotated.dir)).some((e) => /exceeds C12 envelope/.test(e)));

  const outside = await createTempProposal(t, { asset: { placement: [7.9, 0, 0, yaw] } });
  assert.ok((await validateProposalDir(outside.dir)).some((e) => /exceeds C12 envelope/.test(e)));

  // The rotated footprint clears the entrance lane beside the door and blocks it in front of it.
  const clear = await createTempProposal(t, { asset: { placement: [2.5, 0, 3.5, yaw] } });
  assert.deepEqual(await validateProposalDir(clear.dir), []);

  const doorway = await createTempProposal(t, { asset: { placement: [1.4, 0, 3.5, yaw] } });
  assert.ok((await validateProposalDir(doorway.dir)).some((e) => /entrance lane/.test(e)));
});

test("rejects undersized or missing previews and symlinks", async (t) => {
  const smallPng = await createTempProposal(t, { png: makePng(320, 180) });
  assert.ok((await validateProposalDir(smallPng.dir)).some((e) => /below minimum/.test(e)));

  const missing = await createTempProposal(t, { skip3q: true });
  assert.ok((await validateProposalDir(missing.dir)).some((e) => /preview_3q\.png/.test(e)));

  const { root, dir } = await createTempProposal(t);
  const linkDir = join(root, "symlink-prop");
  await symlink(dir, linkDir);
  assert.ok((await validateProposalDir(linkDir)).some((e) => /regular directory/.test(e)));
});

test("inspectGlb and inspectPreviewImage return expected metrics", () => {
  const glb = makeGlb({ size: [1.5, 0.8, 0.4], tris: 12 });
  assert.ok(glb.byteLength <= MAX_GLB_BYTES);
  const info = inspectGlb(glb);
  assert.equal(info.tris, 12);
  assert.ok(Math.abs(info.size_m[0] - 1.5) < 1e-5);
  assert.deepEqual(inspectPreviewImage(makePng(640, 360)), { format: "png", width: 640, height: 360 });
});

const jpegSoi = Buffer.from([0xff, 0xd8]);
const jpegSof = Buffer.from([
  0xff, 0xc0, 0x00, 0x0b, 8, 0x01, 0x68, 0x02, 0x80, 1, 1, 0x11, 0,
]);

for (const fill of [0, 1, 2, 3]) {
  test(`reads JPEG dimensions with ${fill} fill bytes before SOF`, () => {
    const header = Buffer.concat([jpegSoi, Buffer.alloc(fill, 0xff), jpegSof]);
    assert.deepEqual(inspectPreviewImage(header), { format: "jpeg", width: 640, height: 360 });
  });
}

test("rejects JPEG fill bytes without a following marker", () => {
  const truncated = Buffer.concat([jpegSoi, Buffer.alloc(4, 0xff)]);
  assert.throws(() => inspectPreviewImage(truncated), /missing SOF/);
});

test("skips a decoy SOF inside a JPEG comment preceded by a fill byte", () => {
  const decoy = Buffer.from(jpegSof);
  decoy.writeUInt16BE(320, 7);
  const comment = Buffer.from([0xff, 0xff, 0xfe, 0, decoy.length + 2]);
  const header = Buffer.concat([jpegSoi, comment, decoy, jpegSof]);
  assert.deepEqual(inspectPreviewImage(header), { format: "jpeg", width: 640, height: 360 });
});

test("rejects WebP textures and emissive-only dark materials, accepts baseColor+emissive", () => {
  assert.throws(
    () => inspectGlb(makeGlb({ extensionsUsed: ["EXT_texture_webp"] })),
    /EXT_texture_webp/,
  );
  assert.throws(
    () => inspectGlb(makeGlb({ imageMimeType: "image/webp" })),
    /image\/webp/,
  );
  assert.throws(
    () => inspectGlb(makeGlb({
      materials: [{
        emissiveTexture: { index: 0 },
        pbrMetallicRoughness: { baseColorFactor: [0.002, 0.002, 0.002, 1] },
      }],
    })),
    /emissiveTexture without baseColorTexture/,
  );
  const validEmissive = makeGlb({
    imageMimeType: "image/png",
    materials: [{
      emissiveTexture: { index: 0 },
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        baseColorTexture: { index: 0 },
      },
    }],
  });
  assert.equal(inspectGlb(validEmissive).tris, 12);
});

function texturedEmissiveGlb(baseColorFactor) {
  return makeGlb({
    imageMimeType: "image/png",
    materials: [{
      emissiveTexture: { index: 0 },
      pbrMetallicRoughness: { baseColorTexture: { index: 0 }, baseColorFactor },
    }],
  });
}

test("rejects a dark emissive base even with a base color texture", () => {
  const glb = texturedEmissiveGlb([0, 0, 0, 1]);
  assert.throws(() => inspectGlb(glb), /emissiveTexture on a dark baseColorFactor/);
});

test("accepts a textured emissive base with one RGB channel at the cutoff", () => {
  const glb = texturedEmissiveGlb([0, 0.05, 0, 1]);
  assert.equal(inspectGlb(glb).tris, 12);
});

function glbFromChunks(chunks) {
  const parts = chunks.flatMap(({ type, body }) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(body.byteLength, 0);
    head.writeUInt32LE(type, 4);
    return [head, body];
  });
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + parts.reduce((n, p) => n + p.byteLength, 0), 8);
  return Buffer.concat([header, ...parts]);
}

function splitGlbChunks(glb) {
  const chunks = [];
  for (let offset = 12; offset < glb.byteLength;) {
    const length = glb.readUInt32LE(offset);
    chunks.push({ type: glb.readUInt32LE(offset + 4), body: glb.subarray(offset + 8, offset + 8 + length) });
    offset += 8 + length;
  }
  return chunks;
}

test("inspectGlb refuses a second BIN chunk that would replace the measured geometry", () => {
  const [json, bin] = splitGlbChunks(makeGlb({ size: [1, 1, 1] }));
  const [, bigBin] = splitGlbChunks(makeGlb({ size: [40, 40, 40] }));
  assert.deepEqual(inspectGlb(glbFromChunks([json, bin])).size_m.map(Math.round), [1, 1, 1]);
  assert.throws(() => inspectGlb(glbFromChunks([json, bin, bigBin])), /BIN chunk must directly follow the JSON chunk/);
});

test("inspectGlb refuses a GLB whose first chunk is not JSON", () => {
  const [json, bin] = splitGlbChunks(makeGlb());
  assert.throws(() => inspectGlb(glbFromChunks([bin, json])), /first chunk must be the JSON chunk/);
});

test("inspectGlb refuses a chunk length that is not 4-byte aligned", () => {
  const [json, bin] = splitGlbChunks(makeGlb());
  const odd = { type: bin.type, body: Buffer.concat([bin.body, Buffer.alloc(1)]) };
  assert.throws(() => inspectGlb(glbFromChunks([json, odd])), /not 4-byte aligned/);
});

test("inspectGlb still ignores an unknown chunk after the BIN chunk", () => {
  const [json, bin] = splitGlbChunks(makeGlb({ size: [1, 1, 1] }));
  const extra = { type: 0x41424344, body: Buffer.alloc(4) };
  assert.equal(inspectGlb(glbFromChunks([json, bin, extra])).meshes, 1);
});

test("inspectGlb refuses non-object JSON chunk roots and repeated JSON chunks", () => {
  const [json, bin] = splitGlbChunks(makeGlb({ size: [1, 1, 1] }));
  const jsonChunk = (raw) => {
    const pad = (4 - (Buffer.byteLength(raw) % 4)) % 4;
    return { type: 0x4e4f534a, body: Buffer.from(raw + " ".repeat(pad), "utf8") };
  };
  for (const badRoot of ["null", "[]", "123", '"mesh"']) {
    assert.throws(() => inspectGlb(glbFromChunks([jsonChunk(badRoot), bin])), /JSON chunk root must be an object/);
  }
  assert.throws(() => inspectGlb(glbFromChunks([jsonChunk("null"), json])), /JSON chunk root must be an object/);
  assert.throws(() => inspectGlb(glbFromChunks([json, json])), /duplicate JSON chunk in GLB/);
  assert.throws(() => inspectGlb(glbFromChunks([json, bin, json])), /duplicate JSON chunk in GLB/);
});
