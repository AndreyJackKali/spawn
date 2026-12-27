import assert from "node:assert/strict";
import test from "node:test";
import { CONFORMANCE, type Bench } from "../src/conformance.ts";
import { TESTED_VIRTAX } from "../src/providers/virtax.ts";
import { wireBench } from "../src/testing/virtax-wire.ts";

/* On virtax's own SDK and its own stand-in for a cluster. Without the package
 * there is nothing to run, which is fine on a computer that hasn't installed
 * it, and never fine in the repository's checks. */
const installed = await import("virtax/testing").then(() => true, () => false);
const skip = !installed && !process.env["CI"] ? "virtax isn't installed (npm ci)" : false;

test("the SDK is the version that this code says it was tested with", { skip }, async () => {
  const { readFile } = await import("node:fs/promises");
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.ok((TESTED_VIRTAX as readonly string[]).includes(lock.packages["node_modules/virtax"].version));
});

for (const one of CONFORMANCE) test(`virtax, its own stand-in: ${one.name}`, { skip }, async () => {
  // All clients of one process reach the newest stand-in, so there is one at a time.
  let open: Bench | null = null;
  try { await one.run(async () => { await open?.close(); return (open = await wireBench()); }); } finally { await (open as Bench | null)?.close(); }
});
