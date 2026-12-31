import assert from "node:assert/strict";
import { constants } from "node:fs";
import { deflateSync } from "node:zlib";
import { lstat, mkdtemp, mkdir, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateProposalDir } from "./check.mjs";
import { prepareProposalDir } from "./prepare.mjs";

const execFileAsync = promisify(execFile);
const PREPARE_CLI = fileURLToPath(new URL("./prepare.mjs", import.meta.url));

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
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

function makeGlb(size = [1.8, 0.75, 0.55], tris = 12) {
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
  const pad = idxBytes.byteLength % 4 ? 4 - (idxBytes.byteLength % 4) : 0;
  const binRaw = Buffer.concat([posBytes, idxBytes, Buffer.alloc(pad)]);

  const gltf = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: binRaw.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength, target: 34962 },
      { buffer: 0, byteOffset: posBytes.byteLength, byteLength: idxBytes.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-hx, 0, -hz], max: [hx, sy, hz] },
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

test("prepareProposalDir fills GLB metadata and passes validation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lattice-prepare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "prep-bench");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0.75, 0.55], 12));
  const png = makePng(640, 360);
  await writeFile(join(dir, "preview_front.png"), png);
  await writeFile(join(dir, "preview_3q.png"), png);

  const rawProposal = {
    schema_version: "spawn.lattice.proposal.v1",
    id: "prep-bench",
    title: "Prepared bench",
    target: { kind: "shared_catalog", room_id: "shared" },
    author: "contributor",
    summary: "Bench proposal populated automatically by prepare.mjs.",
    assets: [
      {
        id: "prep_bench_v1",
        name: "Prepared bench",
        role: "part",
        use: "shared_catalog",
        fallback_shape: "bench",
        file: "bench.glb",
        sha256: "0".repeat(64),
        bytes: 1,
        tris: 1,
        size_m: [1, 1, 1],
        placement: [0, 0, 0, 0],
        license: "CC0-1.0",
        source: "synthetic test fixture",
        tags: ["bench"],
        previews: ["preview_front.png", "preview_3q.png"],
      },
    ],
  };
  const proposalPath = join(dir, "proposal.json");
  const originalText = JSON.stringify(rawProposal, null, 2) + "\n";
  await writeFile(proposalPath, originalText, "utf8");

  // Dry run leaves proposal.json untouched.
  const dry = await prepareProposalDir(dir, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(await readFile(proposalPath, "utf8"), originalText);
  assert.equal(dry.updates[0].tris, 12);

  // Real run populates exact values and clears all validation errors.
  await prepareProposalDir(dir);
  assert.deepEqual(await validateProposalDir(dir), []);
  const updated = JSON.parse(await readFile(proposalPath, "utf8"));
  assert.deepEqual(updated.assets[0].size_m, [1.8, 0.75, 0.55]);
  assert.equal(updated.assets[0].tris, 12);

  await t.test("preserves thin dimensions while rounding other axes to millimeters", async () => {
    const height = 1 / 4096;
    const expected = [1.813, height, 0.563];
    await writeFile(join(dir, "bench.glb"), makeGlb([1.8125, height, 0.5625]));
    const preview = await prepareProposalDir(dir, { dryRun: true });
    assert.deepEqual(preview.updates[0].size_m, expected);
    await prepareProposalDir(dir);
    const thin = JSON.parse(await readFile(proposalPath, "utf8"));
    assert.deepEqual(thin.assets[0].size_m, expected);
    assert.deepEqual(await validateProposalDir(dir), []);
  });

  await t.test("clamps zero-thickness planar meshes to 0.001 m so prepared size_m validates", async () => {
    await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0, 0.55], 4));
    await prepareProposalDir(dir);
    const planar = JSON.parse(await readFile(proposalPath, "utf8"));
    assert.deepEqual(planar.assets[0].size_m, [1.8, 0.001, 0.55]);
    assert.deepEqual(await validateProposalDir(dir), []);
  });

  await t.test("refuses 0-triangle GLBs, array asset entries, symlinks, and unknown CLI flags", async () => {
    const beforeZeroTris = await readFile(proposalPath, "utf8");
    await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0.75, 0.55], 0));
    await assert.rejects(prepareProposalDir(dir), /has no triangles/);
    assert.equal(await readFile(proposalPath, "utf8"), beforeZeroTris);

    await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0.75, 0.55], 12));
    await writeFile(proposalPath, JSON.stringify({ ...rawProposal, assets: [[]] }, null, 2) + "\n", "utf8");
    await assert.rejects(prepareProposalDir(dir), /assets\[0\] must be an object/);

    const outside = join(root, "outside-proposal.json");
    await writeFile(outside, originalText, "utf8");
    await rm(proposalPath);
    await symlink(outside, proposalPath);
    await assert.rejects(prepareProposalDir(dir), /symbolic link not allowed/);

    await assert.rejects(execFileAsync(process.execPath, [PREPARE_CLI, "--unknown-flag"]), (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /Usage: node lattice\/prepare\.mjs <proposal-dir> \[--dry-run\]/);
      return true;
    });
  });

  await t.test("rejects a short read when proposal.json shrinks between stat and read", async () => {
    await rm(proposalPath, { force: true });
    const paddedText = JSON.stringify({ ...rawProposal, notes: "x".repeat(120) }, null, 2) + "\n";
    const shorterValidText = JSON.stringify(rawProposal) + "\n";
    await writeFile(proposalPath, paddedText, "utf8");
    await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0.75, 0.55], 12));

    let shrunkOnce = false;
    const shortReadIo = {
      lstat,
      async open(targetPath, flags) {
        const fh = await open(targetPath, flags);
        if (!shrunkOnce && targetPath === proposalPath) {
          const origStat = fh.stat.bind(fh);
          fh.stat = async (...args) => {
            const st = await origStat(...args);
            shrunkOnce = true;
            await writeFile(proposalPath, shorterValidText, "utf8");
            return st;
          };
        }
        return fh;
      },
    };

    await assert.rejects(prepareProposalDir(dir, { io: shortReadIo }), /file changed size while reading/);
  });

  await t.test("preserves newer editor saves when proposal.json is modified or replaced during asset inspection", async () => {
    await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0.75, 0.55], 12));
    const editorScratch = join(dir, ".unrelated-editor.tmp");
    await writeFile(editorScratch, "keep me", "utf8");
    t.after(() => rm(editorScratch, { force: true }));

    // Case 1: in-place editor save while bench.glb is being opened/inspected.
    await writeFile(proposalPath, originalText, "utf8");
    const inPlaceEditorText = JSON.stringify({ ...rawProposal, title: "Editor In-Place Save" }, null, 2) + "\n";
    const inPlaceIo = {
      lstat,
      async open(targetPath, flags) {
        if (targetPath.endsWith("bench.glb")) {
          await writeFile(proposalPath, inPlaceEditorText, "utf8");
        }
        return open(targetPath, flags);
      },
    };
    await assert.rejects(prepareProposalDir(dir, { io: inPlaceIo }), /proposal changed while preparing/);
    assert.equal(await readFile(proposalPath, "utf8"), inPlaceEditorText);
    assert.equal(await readFile(editorScratch, "utf8"), "keep me");
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".proposal.json.prepare-")), []);

    // Case 2: atomic temp-file + rename editor save while bench.glb is being opened/inspected.
    await writeFile(proposalPath, originalText, "utf8");
    const atomicEditorText = JSON.stringify({ ...rawProposal, title: "Editor Atomic Save" }, null, 2) + "\n";
    const atomicIo = {
      lstat,
      async open(targetPath, flags) {
        if (targetPath.endsWith("bench.glb")) {
          const tmpSave = join(dir, ".proposal.json.editor.tmp");
          await writeFile(tmpSave, atomicEditorText, "utf8");
          await rename(tmpSave, proposalPath);
        }
        return open(targetPath, flags);
      },
    };
    await assert.rejects(prepareProposalDir(dir, { io: atomicIo }), /proposal changed while preparing/);
    assert.equal(await readFile(proposalPath, "utf8"), atomicEditorText);
    assert.equal(await readFile(editorScratch, "utf8"), "keep me");
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".proposal.json.prepare-")), []);
  });

  await t.test("preserves original proposal.json and cleans only its own temp file on partial write then I/O error", async () => {
    await writeFile(join(dir, "bench.glb"), makeGlb([1.8, 0.75, 0.55], 12));
    await writeFile(proposalPath, originalText, "utf8");
    const bystanderTmp = join(dir, ".editor-bystander.tmp");
    await writeFile(bystanderTmp, "untouched bystander", "utf8");
    t.after(() => rm(bystanderTmp, { force: true }));

    let writeCalls = 0;
    const partialWriteErrorIo = {
      lstat,
      async open(targetPath, flags, mode) {
        const fh = await open(targetPath, flags, mode);
        if ((flags & (constants.O_WRONLY | constants.O_RDWR)) !== 0) {
          const origWrite = fh.write.bind(fh);
          fh.write = async (buf, offset, length, position) => {
            writeCalls += 1;
            if (writeCalls === 1) {
              return origWrite(buf, offset, Math.min(24, length), position);
            }
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          };
        }
        return fh;
      },
    };

    await assert.rejects(prepareProposalDir(dir, { io: partialWriteErrorIo }), /ENOSPC/);
    assert.equal(writeCalls, 2);
    assert.equal(await readFile(proposalPath, "utf8"), originalText, "failed write must leave original intact");
    assert.equal(await readFile(bystanderTmp, "utf8"), "untouched bystander");
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".proposal.json.prepare-")), []);
  });
});
