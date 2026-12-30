import assert from "node:assert/strict";
import { test } from "node:test";
import { sceneBounds } from "./glb-bounds.mjs";

// Two vertices (0,0,0) and (1,2,3), followed by bytes that belong to another view.
function fixture({ count = 2, byteLength = 24, byteStride } = {}) {
  const floats = new Float32Array([0, 0, 0, 1, 2, 3, 50, 50, 50]);
  const bin = new Uint8Array(floats.buffer);
  const gltf = {
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength, ...(byteStride === undefined ? {} : { byteStride }) },
      { buffer: 0, byteOffset: 24, byteLength: 12 },
    ],
    accessors: [{ bufferView: 0, componentType: 5126, count, type: "VEC3" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  };
  return { gltf, bin };
}

test("sceneBounds measures vertices that lie inside their bufferView", () => {
  const { gltf, bin } = fixture();
  assert.deepEqual(sceneBounds(gltf, bin), { min: [0, 0, 0], max: [1, 2, 3] });
});

test("sceneBounds refuses a POSITION accessor that reads into the next bufferView", () => {
  const { gltf, bin } = fixture({ count: 3 });
  assert.throws(() => sceneBounds(gltf, bin), /reads past the end of its bufferView/);
});

test("sceneBounds refuses a POSITION accessor that reads past the binary chunk", () => {
  const { gltf, bin } = fixture({ count: 4, byteLength: 48 });
  assert.throws(() => sceneBounds(gltf, bin), /reads past the end of its bufferView/);
});

test("sceneBounds refuses a byteStride smaller than one VEC3 of floats", () => {
  const { gltf, bin } = fixture({ byteStride: 4 });
  assert.throws(() => sceneBounds(gltf, bin), /reads past the end of its bufferView/);
});

test("sceneBounds accepts an empty POSITION accessor as no geometry", () => {
  const { gltf, bin } = fixture({ count: 0 });
  assert.equal(sceneBounds(gltf, bin), null);
});
