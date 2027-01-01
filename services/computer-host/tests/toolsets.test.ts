import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FileToolsets } from "../src/toolsets.ts";

const DIGEST = "sha256:" + "a".repeat(64);
const base = {
  schema: "spawn.toolset.v1",
  id: "base",
  version: 1,
  image: `ghcr.io/spawn/base@${DIGEST}`,
  size: "small",
  boot_disk_gib: 8,
  provides: [],
  sites: [],
  restart: [],
  review: { state: "reviewed" },
};

function dirWith(t: TestContext, entry: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "toolsets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "base.v1"));
  writeFileSync(join(dir, "base.v1", "toolset.json"), JSON.stringify(entry));
  return dir;
}

test("FileToolsets rejects unknown review states, empty image names, and non-positive boot disk sizes", (t) => {
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, review: { state: "rejected" } })), /review state/);
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, review: { state: "draft" } })), /review state/);
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, review: undefined })), /review state/);
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, image: `@${DIGEST}` })), /no digest/);
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, boot_disk_gib: 0 })), /boot_disk_gib/);
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, boot_disk_gib: -4 })), /boot_disk_gib/);
  assert.throws(() => new FileToolsets(dirWith(t, { ...base, boot_disk_gib: null })), /boot_disk_gib/);

  const valid = new FileToolsets(dirWith(t, base));
  assert.equal(valid.current().length, 1);
  assert.deepEqual(valid.find(DIGEST), {
    image: `ghcr.io/spawn/base@${DIGEST}`,
    boot_disk_bytes: 8 * 1024 ** 3,
    retired: false,
    restart: [],
  });
});
