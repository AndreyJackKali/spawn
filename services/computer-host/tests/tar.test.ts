import assert from "node:assert/strict";
import test from "node:test";
import { after, before } from "../src/tar.ts";

function verifyChecksum(block: Buffer) {
  const stored = parseInt(block.subarray(148, 155).toString("latin1").replace(/\0.*$/, ""), 8);
  const copy = Buffer.from(block);
  copy.write("        ", 148, "latin1");
  let sum = 0;
  for (const byte of copy) sum += byte;
  assert.equal(stored, sum);
}

test("tar before validates bounds and emits PAX size record for >= 8 GiB entries", () => {
  const eightGib = 8 * 1024 ** 3;
  const seconds = 1_700_000_000;
  const out = before({ path: "big.bin", folder: false, program: false, bytes: eightGib }, seconds);
  assert.ok(out.byteLength >= 1536, "expected PAX header + data + ustar header");
  const paxHeader = out.subarray(0, 512);
  verifyChecksum(paxHeader);
  assert.equal(paxHeader.subarray(156, 157).toString("latin1"), "x");
  const paxLen = parseInt(paxHeader.subarray(124, 136).toString("latin1").replace(/\0.*$/, ""), 8);
  const paxBody = out.subarray(512, 512 + paxLen).toString("utf8");
  assert.equal(paxBody, `19 size=${eightGib}\n`);
  const fileHeader = out.subarray(out.byteLength - 512);
  verifyChecksum(fileHeader);
  assert.equal(fileHeader.subarray(124, 136).toString("latin1"), "00000000000\0");
  assert.equal(fileHeader.subarray(136, 148).toString("latin1"), `${seconds.toString(8).padStart(11, "0")}\0`);

  // Combined long path and >= 8 GiB size puts both records in one PAX header.
  const longPath = "dir/" + "a".repeat(120) + ".bin";
  const both = before({ path: longPath, folder: false, program: false, bytes: eightGib }, seconds);
  const bothPaxLen = parseInt(both.subarray(124, 136).toString("latin1").replace(/\0.*$/, ""), 8);
  const bothPaxBody = both.subarray(512, 512 + bothPaxLen).toString("utf8");
  assert.ok(bothPaxBody.includes(` path=./${longPath}\n`));
  assert.ok(bothPaxBody.includes(` size=${eightGib}\n`));

  for (const badSeconds of [-1, 1.5, Number.NaN, 0o100000000000]) {
    assert.throws(() => before({ path: "a.txt", folder: false, program: false, bytes: 1 }, badSeconds), RangeError);
  }
  for (const badBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => before({ path: "a.txt", folder: false, program: false, bytes: badBytes }, seconds), RangeError);
    assert.throws(() => after(badBytes), RangeError);
  }
});
