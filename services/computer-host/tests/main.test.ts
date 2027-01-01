import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSettings, startHost } from "../src/main.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { makeOperation } from "../src/contract.ts";
import { HostBench, PortsBench, newId } from "../src/testing/host-bench.ts";
import { signRequest } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";
import { readScreenFrame } from "../../../protocol/spawn-backend/src/core/room-computer-screen.ts";

test("settings without TLS or keys are refused", () => {
  const good = { server: "srv_one", listen: { address: "127.0.0.1", port: 0 }, journal: "j.db", signing_keys: { a: "x" }, tls: { key_file: "k", cert_file: "c" }, gateway: { control: "/run/g", address: "http://10.64.0.1:80" } };
  assert.equal(readSettings(good).server, "srv_one");
  for (const over of [{ server: "one" }, { listen: null }, { journal: 1 }, { signing_keys: null }, { tls: undefined }, { gateway: { control: "/run/g", address: "https://a.example" } }]) assert.throws(() => readSettings({ ...good, ...over }));
});

test("a host starts, answers over TLS, shows a computer's screen, and stops", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "main-")), key_file = join(dir, "test-key"), cert_file = join(dir, "test-cert");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key_file, "-out", cert_file, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" }); } catch { return t.skip("there is no openssl here"); }
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as { publicKey: CryptoKey; privateKey: CryptoKey };
  const signing = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
  const { stop } = await startHost({ server: "srv_one", listen: { address: "127.0.0.1", port: 48_211 }, journal: join(dir, "journal.db"), signing_keys: { "spawn-1": signing }, tls: { key_file, cert_file }, gateway: { control: join(dir, "none"), address: "http://10.64.0.1" } }, new MemoryProvider(new MemoryServer()), new PortsBench());
  let stopped = false; t.after(() => stopped || stop());
  const status = await new Promise((resolve, reject) => { request({ host: "127.0.0.1", port: 48_211, path: "/v1/health", rejectUnauthorized: false, agent: false }, (response) => { response.resume(); resolve(response.statusCode); }).on("error", reject).end(); });
  assert.equal(status, 401, "it answers, and only to SPAWN");
  const call = async (method: string, path: string, value?: unknown) => {
    const body = Buffer.from(value === undefined ? "" : JSON.stringify(value)), headers = await signRequest({ server: "srv_one", method, path, body }, { key_id: "spawn-1", private_key: keys.privateKey }, Date.now());
    return new Promise<Record<string, unknown>>((resolve, reject) => { request({ host: "127.0.0.1", port: 48_211, method, path, headers: { ...headers, "content-length": body.byteLength }, rejectUnauthorized: false, agent: false }, (response) => { const parts: Buffer[] = []; response.on("data", (part: Buffer) => parts.push(part)).on("end", () => { const text = Buffer.concat(parts).toString(); if (response.statusCode === 200) resolve(JSON.parse(text)); else reject(new Error(`${response.statusCode} ${text}`)); }); }).on("error", reject).end(body); });
  };
  const until = async <T>(what: () => Promise<T | undefined | false>): Promise<T> => { for (let tries = 0; tries < 200; tries++) { const got = await what(); if (got) return got; await new Promise((resolve) => setTimeout(resolve, 20)); } throw new Error("never"); };
  const bench = new HostBench(), id = newId("cmp"); bench.ms = Date.now(); t.after(() => bench.close());
  await call("PUT", `/v1/computers/${id}`, { operation: bench.ensure(id, 1), place: null });
  await until(async () => (await call("GET", `/v1/computers/${id}`))["seen"] === "awake");
  await call("POST", `/v1/computers/${id}/commands?wait=5`, makeOperation("command", { op_id: newId("op"), computer_id: id, generation: 1, expires_at: new Date(Date.now() + 60_000).toISOString(), input: { command_id: newId("cmd"), words: ["echo", "hello there"], folder: "", time_limit_seconds: 60, asked_by: "agent-1" } }));
  const shown = await until(async () => readScreenFrame(await call("GET", `/v1/computers/${id}/screen`)).commands.find((one) => one.ended_at));
  assert.deepEqual([shown.untrusted_words, shown.untrusted_lines], ["echo 'hello there'", ["hello there"]]);
  stopped = true;
  await stop();
});

test("readSettings rejects out-of-range ports, arrays, empty paths, and malformed gateway addresses", () => {
  const good = {
    server: "srv_one",
    listen: { address: "127.0.0.1", port: 8443 },
    journal: "j.db",
    signing_keys: { a: "x" },
    tls: { key_file: "k", cert_file: "c" },
    gateway: { control: "/run/g", address: "http://10.64.0.1:80" },
  };
  assert.equal(readSettings({ ...good, gateway: { control: "/run/g", address: "http://[::1]:8080" } }).server, "srv_one");
  assert.throws(() => readSettings([]));
  for (const over of [
    { listen: { address: "127.0.0.1", port: -1 } },
    { listen: { address: "127.0.0.1", port: 65536 } },
    { listen: { address: "", port: 8443 } },
    { journal: "" },
    { signing_keys: [] },
    { tls: { key_file: "", cert_file: "c" } },
    { tls: { key_file: "k", cert_file: "" } },
    { gateway: { control: "", address: "http://10.64.0.1" } },
    { gateway: { control: "/run/g", address: "http://deadbeef" } },
    { gateway: { control: "/run/g", address: "http://:::" } },
    { gateway: { control: "/run/g", address: "http://10.64.0.1:0" } },
    { gateway: { control: "/run/g", address: "http://10.64.0.1:99999" } },
    { gateway: { control: "/run/g", address: "http://2130706433" } },
  ]) {
    assert.throws(() => readSettings({ ...good, ...over }), JSON.stringify(over));
  }
});
