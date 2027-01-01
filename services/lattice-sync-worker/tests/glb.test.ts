import { describe, expect, it } from "vitest";
import { encodeGlb, formatYardIndex, parseGlb, parseYardIndex, prepareGlbForYard, renderYardJs, type GltfJson } from "../src/glb";

function makeGlb(overrides: Partial<GltfJson> = {}) {
  const pos = new Float32Array([-1, 0, -0.5, 1, 0, -0.5, 1, 2, -0.5, -1, 2, -0.5]);
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const bin = new Uint8Array(pos.byteLength + idx.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(idx.buffer), pos.byteLength);
  const gltf: GltfJson = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength },
    ],
    accessors: [
      { count: 4, min: [-1, 0, -0.5], max: [1, 2, -0.5] },
      { count: 6 },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    materials: [
      {
        name: "screen_dispatch",
        emissiveFactor: [1, 1, 1],
        emissiveTexture: { index: 0 },
        extensions: { KHR_materials_emissive_strength: { emissiveStrength: 2.4 } },
        pbrMetallicRoughness: {
          baseColorFactor: [0.001, 0.002, 0.004, 1],
          metallicFactor: 0,
          roughnessFactor: 0.25,
        },
      },
    ],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    textures: [{ source: 0 }],
    ...overrides,
  };
  return encodeGlb(gltf, bin);
}

describe("GLB preparation for @backroom/lattice", () => {
  it("promotes emissiveTexture to baseColorTexture with white baseColorFactor and generates yardGlow JS", () => {
    const raw = makeGlb();
    const res = prepareGlbForYard(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.matsPatched).toBe(1);
    expect(res.tris).toBe(2);
    expect(res.h).toBe(2);
    expect(res.bounds).toBe(2);
    expect(res.yardMat).toEqual([[2.4, 2.4, 2.4, -0.25]]);
    expect(res.yardMetal).toEqual([0]);

    const reparsed = parseGlb(res.bytes);
    const pbr = reparsed.gltf.materials![0].pbrMetallicRoughness!;
    expect(pbr.baseColorTexture).toEqual({ index: 0 });
    expect(pbr.baseColorFactor).toEqual([1, 1, 1, 1]);

    const js = renderYardJs("sw_dispatch_screen_wall", "cdn/value.abc.glb", res);
    expect(js).toContain("export const model='cdn/value.abc.glb'");
    expect(js).toContain("import {finish} from '../yardGlow.js'");
    expect(js).toContain("vec4f(2.400000,2.400000,2.400000,-0.250000)");
  });

  it("puts the pivot under the middle of the placed scene, as Lattice's own entries do", () => {
    const pivot = (overrides: Partial<GltfJson>) => {
      const res = prepareGlbForYard(makeGlb(overrides));
      if (!res.ok) throw new Error(res.reason);
      return [res.x, res.y, res.z, res.h];
    };
    // The nodes and bounds of sw_cutting_bay (997b6938), which floated 1.45 m up in dev.
    const box = (min: number[], max: number[]) => ({ count: 3, min, max });
    const bay: Partial<GltfJson> = {
      accessors: [
        box([-1.5946149826049805, 0, -0.6200000047683716], [1.5946149826049805, 2.8946149349212646, -0.2799999713897705]),
        box([-1.659999966621399, 0, -0.699999988079071], [1.659999966621399, 1.6099998950958252, -0.12000000476837158]),
        box([-0.8999999761581421, 0, 0.09999996423721313], [0.8999999761581421, 0.012000000104308128, 1.2999999523162842]),
        box([-1.3600000143051147, 0, -0.20000000298023224], [-0.9399999976158142, 1.2999999523162842, 0.20000000298023224]),
      ],
      meshes: [{ primitives: [0, 1, 2].map((POSITION) => ({ attributes: { POSITION } })) }, { primitives: [{ attributes: { POSITION: 3 } }] }],
      scene: 0, scenes: [{ nodes: [2] }],
      nodes: [{ mesh: 0 }, { mesh: 1 }, { children: [0, 1], translation: [0, 0, -0.29999998211860657] }],
    };
    expect(pivot(bay)).toEqual([0, 0, 0, 2.8946149]);
    // Raised, scaled and turned a quarter: the 2 x 2 x 0 plate stands along z, from 0.83 up.
    const plate = { scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, translation: [3, 0.83, 1], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [1, 0.5, 2] }] };
    expect(pivot(plate)).toEqual([2, 0.83, 1, 1]);
    // A turned piece is measured by its vertices, not by the corners of its box.
    const real = { accessors: [{ count: 3, bufferView: 0, componentType: 5126, min: [-1, 0, -0.5], max: [1, 2, -0.5] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] };
    const tilted = pivot({ ...real, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, rotation: [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)] }] });
    expect(tilted[1]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(tilted[3]).toBeCloseTo(2 * Math.SQRT2, 5);
    expect(prepareGlbForYard(makeGlb({ scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, children: [0] }] })).ok).toBe(false);
  });

  it("skips WebP, compressed, and external URI GLBs with explicit reasons", () => {
    expect(prepareGlbForYard(makeGlb({ extensionsRequired: ["EXT_texture_webp"] }))).toEqual({
      ok: false,
      reason: "webp_requires_png_or_jpeg",
    });
    expect(prepareGlbForYard(makeGlb({ extensionsRequired: ["KHR_draco_mesh_compression"] }))).toEqual({
      ok: false,
      reason: "compressed_mesh_unsupported",
    });
    expect(prepareGlbForYard(makeGlb({ buffers: [{ byteLength: 16, uri: "ext.bin" }] }))).toEqual({
      ok: false,
      reason: "external_buffer_uri",
    });
  });

  it("round-trips yardIndex.js formatting and parsing", () => {
    const sample = {
      ["a".repeat(64)]: {
        bytes: 1234,
        role: "part" as const,
        models: [{ prop: "yard/demo", path: "cdn/value.b.glb", x: 0, y: 0.5, z: 0, h: 1, tris: 12 }],
      },
    };
    const formatted = formatYardIndex(sample);
    expect(parseYardIndex(formatted)).toEqual(sample);
  });
});

describe("parseGlb JSON root validation", () => {
  it("rejects non-object JSON chunks cleanly in parseGlb and prepareGlbForYard", () => {
    for (const payload of ["[]  ", "42  ", '"hi"', "true"]) {
      const jsonBytes = new TextEncoder().encode(payload);
      const buf = new Uint8Array(12 + 8 + jsonBytes.byteLength);
      const v = new DataView(buf.buffer);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(4, 2, true);
      v.setUint32(8, buf.byteLength, true);
      v.setUint32(12, jsonBytes.byteLength, true);
      v.setUint32(16, 0x4e4f534a, true);
      buf.set(jsonBytes, 20);
      expect(() => parseGlb(buf)).toThrow(/JSON chunk must be an object/i);
      const res = prepareGlbForYard(buf);
      expect(res.ok).toBe(false);
    }
  });
});
