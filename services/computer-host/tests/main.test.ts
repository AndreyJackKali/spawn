import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSettings, startHost } from "../src/main.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { PortsBench } from "../src/testing/host-bench.ts";

test("settings without TLS or keys are refused", () => {
  const good = { server: "srv_one", listen: { address: "127.0.0.1", port: 0 }, journal: "j.db", signing_keys: { a: "x" }, tls: { key_file: "k", cert_file: "c" }, gateway: { control: "/run/g", address: "http://10.64.0.1:80" } };
  assert.equal(readSettings(good).server, "srv_one");
  for (const over of [{ server: "one" }, { listen: null }, { journal: 1 }, { signing_keys: null }, { tls: undefined }, { gateway: { control: "/run/g", address: "https://a.example" } }]) assert.throws(() => readSettings({ ...good, ...over }));
});

test("a host starts, answers over TLS, and stops", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "main-")), key_file = join(dir, "test-key"), cert_file = join(dir, "test-cert");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key_file, "-out", cert_file, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" }); } catch { return t.skip("there is no openssl here"); }
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as { publicKey: CryptoKey };
  const signing = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
  const { stop } = await startHost({ server: "srv_one", listen: { address: "127.0.0.1", port: 48_211 }, journal: join(dir, "journal.db"), signing_keys: { "spawn-1": signing }, tls: { key_file, cert_file }, gateway: { control: join(dir, "none"), address: "http://10.64.0.1" } }, new MemoryProvider(new MemoryServer()), new PortsBench());
  const status = await new Promise((resolve, reject) => { request({ host: "127.0.0.1", port: 48_211, path: "/v1/health", rejectUnauthorized: false, agent: false }, (response) => { response.resume(); resolve(response.statusCode); }).on("error", reject).end(); });
  assert.equal(status, 401, "it answers, and only to SPAWN");
  await stop();
});
