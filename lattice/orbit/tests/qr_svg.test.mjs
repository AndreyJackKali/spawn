import assert from "node:assert/strict";
import test from "node:test";
import { renderQrSvg } from "../lib/qr_svg.js";

test("ORBIT never renders a QR code for just the prefix of a download URL", () => {
  // Version 8-L has 194 data codewords, including the mode and byte count.
  const url = "https://example.test/download?item=".padEnd(192, "a");
  assert.match(renderQrSvg(url), /^<svg /);
  assert.ok(!renderQrSvg(url + "1"), "the 193rd byte cannot be dropped");
});

test("QR capacity counts UTF-8 bytes", () => {
  const prefix = "https://example.test/build/".padEnd(190, "a");
  assert.match(renderQrSvg(prefix + "é"), /^<svg /);
  assert.ok(!renderQrSvg(prefix + "€"), "a three-byte character cannot fit in two bytes");
});
