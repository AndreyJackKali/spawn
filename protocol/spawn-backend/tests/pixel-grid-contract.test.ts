import { describe, expect, it } from "vitest";
import { parsePixelGridResult, pixelGridResultContract } from "../src/external-work/pixel-grid-contract";

const original = () => ({
  schema_version: "spawn.pixel-grid.v1",
  palette: ["#00000000", "#202040ff", "#e4c070ff"],
  frames: [
    { id: "floor", kind: "tile", width: 2, height: 2, pixels: [1, 1, 1, 2] },
    { id: "hero_idle", kind: "sprite", width: 2, height: 2, pixels: [0, 2, 1, 1] },
  ],
});

describe("bounded original pixel-grid results", () => {
  it("returns the original source and a validated renderable palette/grid", () => {
    const source = JSON.stringify(original(), null, 2);
    const result = parsePixelGridResult(source);
    expect(result.original_text).toBe(source);
    expect(result.value.frames[1].pixels).toEqual([0, 2, 1, 1]);
    expect(result.value.palette[0]).toBe("#00000000");
    expect(result.output_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.result_contract).toBe("pixel_grid_v1");
  });

  it.each([
    ["invalid palette reference", (v: ReturnType<typeof original>) => { v.frames[0].pixels[0] = 3; }],
    ["wrong grid length", (v: ReturnType<typeof original>) => { v.frames[0].pixels.pop(); }],
    ["duplicate frame", (v: ReturnType<typeof original>) => { v.frames[1].id = "floor"; }],
    ["fractional pixel", (v: ReturnType<typeof original>) => { v.frames[0].pixels[0] = 0.5; }],
    ["too many frames", (v: ReturnType<typeof original>) => { v.frames = Array.from({length:33}, (_,i) => ({...v.frames[0], id:`tile_${i}`})); }],
    ["excessive dimension", (v: ReturnType<typeof original>) => { v.frames[0].width = 65; }],
  ] as const)("rejects %s without inventing replacement art", (_label, change) => {
    const value = original();
    change(value);
    expect(() => parsePixelGridResult(JSON.stringify(value))).toThrow();
  });

  it("refuses executable fields and text that is not the exact JSON contract", () => {
    expect(() => parsePixelGridResult(JSON.stringify({...original(), script:"alert(1)"}))).toThrow();
    expect(() => parsePixelGridResult("```json\n" + JSON.stringify(original()) + "\n```")).toThrow();
    expect(() => parsePixelGridResult("null")).toThrow();
  });

  it("refuses duplicate JSON members instead of keeping the last value", () => {
    const valid = JSON.stringify(original());
    const duplicatePalette = valid.replace(
      '"palette":',
      '"palette":["#ffffffff"],"palette":',
    );
    const duplicateWidth = valid.replace(
      '"width":2',
      '"wid\\u0074h":1,"width":2',
    );
    expect(() => parsePixelGridResult(duplicatePalette))
      .toThrowError("PIXEL_GRID_JSON_REQUIRED");
    expect(() => parsePixelGridResult(duplicateWidth))
      .toThrowError("PIXEL_GRID_JSON_REQUIRED");
    expect(parsePixelGridResult(valid).value.frames).toHaveLength(2);
  });

  it("applies the pinned serialized text budget including JSON escaping", () => {
    const source = JSON.stringify(original());
    const size = new TextEncoder().encode(JSON.stringify(source)).length;
    expect(parsePixelGridResult(source, size).value.frames).toHaveLength(2);
    expect(() => parsePixelGridResult(source, size-1)).toThrowError("PIXEL_GRID_OUTPUT_TOO_LARGE");
  });

  it("advertises a versioned contract without claiming a qualified service", () => {
    expect(pixelGridResultContract.capability).toBe("art.pixel_grid");
    expect(pixelGridResultContract.output_kind).toBe("text");
    expect(pixelGridResultContract).not.toHaveProperty("service_id");
    expect(pixelGridResultContract).not.toHaveProperty("available");
  });
});
