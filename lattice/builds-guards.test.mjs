import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approveBuild, checkBuilds, floorPlan, glbErrors, prepareBuild } from "./builds.mjs";

function makeGlbFromJsonAndTris(jsonObj, tris = 1, rawJsonOverride = null) {
  const positions = new Float32Array(Math.max(3, tris * 9));
  for (let t = 0; t < tris; t++) {
    positions[t * 9 + 0] = 0;
    positions[t * 9 + 3] = 1;
    positions[t * 9 + 7] = 1;
  }
  const bin = Buffer.from(positions.buffer);
  const jsonText = rawJsonOverride ?? JSON.stringify(jsonObj);
  const jsonPad = (4 - (Buffer.byteLength(jsonText) % 4)) % 4;
  const jsonBuf = Buffer.from(jsonText + " ".repeat(jsonPad), "utf8");
  const total = 12 + 8 + jsonBuf.length + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBuf.copy(out, 20);
  const binHead = 20 + jsonBuf.length;
  out.writeUInt32LE(bin.length, binHead);
  out.writeUInt32LE(0x004e4942, binHead + 4);
  bin.copy(out, binHead + 8);
  return out;
}

function minimalGltf(tris = 1, extras = undefined) {
  return {
    asset: { version: "2.0" },
    ...(extras === undefined ? {} : { extras }),
    buffers: [{ byteLength: Math.max(12, tris * 36) }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: Math.max(12, tris * 36) }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: tris === 0 ? 1 : tris * 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0 },
            ...(tris === 0 ? { mode: 0 } : {}),
          },
        ],
      },
    ],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
}

test("glbErrors catches unapproved links hidden in JSON object keys and refuses duplicate keys", () => {
  const withKeyUrl = makeGlbFromJsonAndTris(minimalGltf(1, { "https://evil.example/exfil": 1 }), 1);
  const { errors } = glbErrors(withKeyUrl);
  assert.ok(errors.some((e) => /inside the model file/.test(e)), `expected blocked key error, got: ${errors.join("; ")}`);

  const baseJson = JSON.stringify(minimalGltf(1));
  const dupJson = baseJson.slice(0, -1) + ',"extras":{"ok":1},"extras":{"https://evil.example/x":1}}';
  const withDupKey = makeGlbFromJsonAndTris(null, 1, dupJson);
  assert.throws(() => glbErrors(withDupKey), /duplicate key "extras"/);
});

test("prepareBuild refuses zero-triangle GLBs, path traversal IDs, and symlinked build files without overwriting build.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "builds-guards-"));
  try {
    const buildsDir = join(root, "builds");
    const dir = join(buildsDir, "north-loft");
    await mkdir(dir, { recursive: true });
    const paths = { builds: buildsDir, approved: join(root, "approved.json"), codeowners: join(root, "CODEOWNERS") };

    const initialManifest = JSON.stringify({
      id: "north-loft",
      rev: 1,
      models: [{ id: "chair", file: "chair.glb", sha256: "0".repeat(64), bytes: 1, tris: 4, size_m: [1, 1, 1] }],
    }, null, 2) + "\n";
    await writeFile(join(dir, "build.json"), initialManifest, "utf8");
    await writeFile(join(dir, "chair.glb"), makeGlbFromJsonAndTris(minimalGltf(0), 0));

    await assert.rejects(prepareBuild("north-loft", paths), /has no triangles/);
    assert.equal(await readFile(join(dir, "build.json"), "utf8"), initialManifest);

    await assert.rejects(prepareBuild("../outside", paths), /build id must be lowercase/);
    await assert.rejects(approveBuild("../outside", "maintainer", paths), /build id must be lowercase/);

    await writeFile(join(dir, "chair.glb"), makeGlbFromJsonAndTris(minimalGltf(2), 2));
    await prepareBuild("north-loft", paths);
    const updated = JSON.parse(await readFile(join(dir, "build.json"), "utf8"));
    assert.equal(updated.models[0].tris, 2);

    const outside = join(root, "outside.json");
    await writeFile(outside, initialManifest, "utf8");
    await rm(join(dir, "build.json"));
    await symlink(outside, join(dir, "build.json"));
    await assert.rejects(prepareBuild("north-loft", paths), /must be a regular file/);

    // Restore regular build.json and verify write-path identity, symlink-swap, concurrent-save, and partial-write-error guards.
    await rm(join(dir, "build.json"));
    await writeFile(join(dir, "build.json"), initialManifest, "utf8");
    const bystander = join(dir, ".bystander.tmp");
    await writeFile(bystander, "keep bystander", "utf8");

    // 1. Partial staged write followed by ENOSPC leaves build.json and bystander intact and removes temp file.
    let writes = 0;
    const partialFailIo = {
      lstat,
      async open(target, flags, mode) {
        const fh = await open(target, flags, mode);
        if ((flags & (constants.O_WRONLY | constants.O_RDWR)) !== 0) {
          const origWrite = fh.write.bind(fh);
          fh.write = async (buf, off, len, pos) => {
            writes += 1;
            if (writes === 1) return origWrite(buf, off, Math.min(20, len), pos);
            throw Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" });
          };
        }
        return fh;
      },
    };
    await assert.rejects(prepareBuild("north-loft", paths, partialFailIo), /ENOSPC/);
    assert.equal(writes, 2);
    assert.equal(await readFile(join(dir, "build.json"), "utf8"), initialManifest);
    assert.equal(await readFile(bystander, "utf8"), "keep bystander");
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".build.json.prepare-")), []);

    // 2. Concurrent editor save while inspecting chair.glb is preserved intact.
    const newerEditorSave = JSON.stringify({
      id: "north-loft",
      rev: 2,
      models: [{ id: "chair", file: "chair.glb", sha256: "0".repeat(64), bytes: 1, tris: 4, size_m: [1, 1, 1] }],
    }, null, 2) + "\n";
    const concurrentSaveIo = {
      lstat,
      async open(target, flags, mode) {
        if (target.endsWith("chair.glb")) {
          const editorTmp = join(dir, ".editor-save.tmp");
          await writeFile(editorTmp, newerEditorSave, "utf8");
          await rename(editorTmp, join(dir, "build.json"));
        }
        return open(target, flags, mode);
      },
    };
    await assert.rejects(prepareBuild("north-loft", paths, concurrentSaveIo), /build\.json changed while preparing/);
    assert.equal(await readFile(join(dir, "build.json"), "utf8"), newerEditorSave);
    assert.equal(await readFile(bystander, "utf8"), "keep bystander");
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".build.json.prepare-")), []);

    // 3. Mid-flight symlink replacement of build.json before write is refused without clobbering target.
    const swapSymlinkIo = {
      lstat,
      async open(target, flags, mode) {
        if (target.endsWith("chair.glb")) {
          await rm(join(dir, "build.json"));
          await symlink(outside, join(dir, "build.json"));
        }
        return open(target, flags, mode);
      },
    };
    await assert.rejects(prepareBuild("north-loft", paths, swapSymlinkIo), /must be a regular file/);
    assert.equal(await readFile(outside, "utf8"), initialManifest);
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".build.json.prepare-")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("floorPlan escapes XML characters in part shapes and colours", () => {
  const svg = floorPlan({
    room: {
      parts: [['box</text><script>alert(1)</script>', 0, 0, 0, 1, 1, 1, 0, '#fff" onload="evil()']],
      lights: [["point", 1, 2, 1, '#ff0" onclick="bad()']],
    },
  });
  assert.ok(!svg.includes("<script>"), "raw script tag should be escaped");
  assert.ok(!svg.includes('onload="evil()"'), "attribute breakout should be escaped");
  assert.ok(svg.includes("&lt;script&gt;") && svg.includes("&quot;"), "escaped entities must appear");
});

test("checkBuilds rejects path-traversal and invalid build IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "builds-check-id-"));
  try {
    const buildsDir = join(root, "builds");
    await mkdir(buildsDir, { recursive: true });
    const paths = { builds: buildsDir, approved: join(root, "approved.json"), codeowners: join(root, "CODEOWNERS") };
    await assert.rejects(checkBuilds(["../outside"], paths), /build id must be lowercase/);
    await assert.rejects(checkBuilds(["Bad_ID"], paths), /build id must be lowercase/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
