import assert from "node:assert/strict";
import { test } from "node:test";
import { sceneBounds } from "./glb-bounds.mjs";

// Two vertices (0,0,0) and (1,2,3), followed by bytes that belong to another view.
function fixture(opts = {}) {
  const count = "count" in opts ? opts.count : 2;
  const viewOffset = "viewOffset" in opts ? opts.viewOffset : 0;
  const byteLength = "byteLength" in opts ? opts.byteLength : 24;
  const { accOffset, byteStride } = opts;
  const floats = new Float32Array([0, 0, 0, 1, 2, 3, 50, 50, 50]);
  const bin = new Uint8Array(floats.buffer);
  const gltf = {
    bufferViews: [
      { buffer: 0, byteOffset: viewOffset, byteLength, ...(byteStride === undefined ? {} : { byteStride }) },
      { buffer: 0, byteOffset: 24, byteLength: 12 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count,
        type: "VEC3",
        ...(accOffset === undefined ? {} : { byteOffset: accOffset }),
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  };
  return { gltf, bin };
}

test("sceneBounds measures vertices that lie inside their bufferView", () => {
  const { gltf, bin } = fixture();
  assert.deepEqual(sceneBounds(gltf, bin), { min: [0, 0, 0], max: [1, 2, 3] });
});

test("sceneBounds measures a valid nonzero-offset, interleaved POSITION bufferView", () => {
  // 16-byte prefix before bufferView, 4-byte attribute before POSITION inside the 24-byte interleaved stride,
  // 12-byte POSITION VEC3, and 8-byte trailing attribute per vertex; sentinels must never be read as positions.
  const floats = new Float32Array([
    999, 999, 999, 999,          // bytes 0..15: preceding view
    777, -1, 0.5, 2, 888, 888,   // bytes 16..39: vertex 0 (POSITION at view+4 = byte 20)
    777, 3, 4, 5, 888, 888,      // bytes 40..63: vertex 1 (POSITION at view+28 = byte 44)
    -999, -999, -999,            // bytes 64..75: trailing view
  ]);
  const bin = new Uint8Array(floats.buffer);
  const gltf = {
    bufferViews: [{ buffer: 0, byteOffset: 16, byteLength: 48, byteStride: 24 }],
    accessors: [{ bufferView: 0, byteOffset: 4, componentType: 5126, count: 2, type: "VEC3" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  };
  assert.deepEqual(sceneBounds(gltf, bin), { min: [-1, 0.5, 2], max: [3, 4, 5] });
});

test("sceneBounds refuses a POSITION accessor that starts before its bufferView or uses unsafe numbers", () => {
  // Negative accessor.byteOffset (-12) from viewOffset=12 would land on byte 0 inside bin if combined unchecked.
  assert.throws(() => {
    const { gltf, bin } = fixture({ viewOffset: 12, byteLength: 24, accOffset: -12, count: 1 });
    sceneBounds(gltf, bin);
  }, /invalid byte bounds/);

  assert.throws(() => {
    const { gltf, bin } = fixture({ viewOffset: -4, byteLength: 24, count: 1 });
    sceneBounds(gltf, bin);
  }, /invalid byte bounds/);

  for (const bad of [undefined, null, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => {
      const { gltf, bin } = fixture({ byteLength: bad, count: 1 });
      sceneBounds(gltf, bin);
    }, /invalid byte bounds/);
    assert.throws(() => {
      const { gltf, bin } = fixture({ accOffset: bad === undefined ? -1 : bad, count: 1 });
      sceneBounds(gltf, bin);
    }, /invalid byte bounds/);
  }
});

test("sceneBounds refuses a POSITION accessor that reads into the next bufferView", () => {
  const { gltf, bin } = fixture({ count: 3 });
  assert.throws(() => sceneBounds(gltf, bin), /reads past the end of its bufferView/);
});

test("sceneBounds refuses a POSITION accessor or bufferView that exceeds the binary chunk", () => {
  const { gltf, bin } = fixture({ count: 4, byteLength: 48 });
  assert.throws(() => sceneBounds(gltf, bin), /reads past the end of its bufferView/);

  const { gltf: g2, bin: b2 } = fixture({ count: 0, accOffset: 28, byteLength: 24 });
  assert.throws(() => sceneBounds(g2, b2), /reads past the end of its bufferView/);
});

test("sceneBounds refuses a byteStride smaller than one VEC3 of floats", () => {
  const { gltf, bin } = fixture({ byteStride: 4 });
  assert.throws(() => sceneBounds(gltf, bin), /invalid byte bounds/);
});

test("sceneBounds accepts an empty POSITION accessor as no geometry", () => {
  const { gltf, bin } = fixture({ count: 0 });
  assert.equal(sceneBounds(gltf, bin), null);
});

test("sceneBounds rejects NaN or non-finite vertex coordinates and malformed node matrices", () => {
  const floats = new Float32Array([0, 0, 0, 1, 2, 3, Number.NaN, 0, 0]);
  const bin = new Uint8Array(floats.buffer);
  const gltf = {
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  };
  assert.throws(() => sceneBounds(gltf, bin), /not finite/);

  const validFloats = new Float32Array([0, 0, 0, 1, 1, 1]);
  const validBin = new Uint8Array(validFloats.buffer);
  const badNodeGltf = {
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 24 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 2, type: "VEC3" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }, { mesh: 0, matrix: [1, 0, 0, 0] }],
    scenes: [{ nodes: [0, 1] }],
    scene: 0,
  };
  assert.throws(() => sceneBounds(badNodeGltf, validBin), /not finite/);
});
