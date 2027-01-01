import { describe, expect, it } from "vitest";
import { parsePktLines, pktLine } from "../src/git-http";

const enc = new TextEncoder();
const dec = new TextDecoder();

describe("parsePktLines framing guards", () => {
  it("stops cleanly on reserved (<4), negative, or non-hex length prefixes", () => {
    expect(parsePktLines(enc.encode("00030009hello"))).toEqual([]);
    expect(parsePktLines(enc.encode("001z0009hello"))).toEqual([]);
    expect(parsePktLines(enc.encode("-004xxxx"))).toEqual([]);
    const valid = pktLine("ok\n");
    const combined = new Uint8Array(valid.byteLength + 8);
    combined.set(valid, 0);
    combined.set(enc.encode("0003xxxx"), valid.byteLength);
    expect(parsePktLines(combined).map((l) => dec.decode(l))).toEqual(["ok\n"]);
  });
});
