import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { isFault } from "../src/provider.ts";
import { HttpsTransfer, measured, until } from "../src/transfer.ts";

/** An object store over real TLS, that does what a test says. */
async function store(t: TestContext, answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ address: string; transfer: HttpsTransfer } | null> {
  const dir = mkdtempSync(join(tmpdir(), "transfer-")), key = join(dir, "test-key"), cert = join(dir, "test-cert");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" }); } catch { t.skip("there is no openssl here"); return null; }
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { address: `https://localhost:${(server.address() as AddressInfo).port}/object?once=1`, transfer: new HttpsTransfer({ ca: readFileSync(cert) }) };
}
const never = new AbortController().signal;
const all = async (source: AsyncIterable<Uint8Array>) => { const parts: Uint8Array[] = []; for await (const part of source) parts.push(part); return Buffer.concat(parts); };
const pieces = async function* (bytes: Buffer, size = 10_000) { for (let at = 0; at < bytes.byteLength; at += size) yield bytes.subarray(at, at + size); };

test("bytes go out and come back as they were", async (t) => {
  let held = Buffer.alloc(0), size = "";
  const there = await store(t, async (request, response) => {
    if (request.method === "PUT") { size = request.headers["content-length"]!; held = await all(request); response.writeHead(200).end(); } else response.writeHead(200).end(held);
  });
  if (!there) return;
  const bytes = randomBytes(3_000_000), out = measured(pieces(bytes));
  await there.transfer.put(there.address, out.bytes, bytes.byteLength, never);
  assert.ok(held.equals(bytes)); assert.equal(size, "3000000");
  const back = measured(there.transfer.get(there.address, bytes.byteLength, never));
  assert.ok((await all(back.bytes)).equals(bytes));
  assert.deepEqual([back.result(), out.result()], Array(2).fill({ sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, bytes: 3_000_000 }));
});

test("a redirect, a refusal and a broken answer are failures, and nothing is followed", async (t) => {
  let calls = 0;
  const there = await store(t, (request, response) => {
    calls++;
    if (request.url!.includes("away")) return void response.writeHead(302, { location: "/object?once=1" }).end();
    if (request.url!.includes("no")) return void response.writeHead(403).end("<Error>once</Error>");
    if (request.url!.includes("half")) { response.writeHead(200, { "content-length": "100" }); response.write("half"); setTimeout(() => response.destroy(), 5); return; }
    response.writeHead(200).end("ok");
  });
  if (!there) return;
  const at = (name: string) => there.address.replace("object", name);
  for (const name of ["away", "no", "half"]) await assert.rejects(all(there.transfer.get(at(name), 1000, never)), (error) => isFault(error, "lost"), name);
  assert.equal(calls, 3);
  for (const name of ["away", "no"]) await assert.rejects(there.transfer.put(at(name), pieces(randomBytes(2_000_000)), 2_000_000, never), (error) => isFault(error, "lost"), name);
});

test("more than was said is not taken in, and not sent", async (t) => {
  const there = await store(t, async (request, response) => {
    if (request.method === "PUT") { try { await all(request); } catch { return; } return void response.writeHead(200).end(); }
    // One says how much is coming, the other doesn't.
    if (request.url!.includes("said")) response.writeHead(200, { "content-length": "5000000" }); else response.writeHead(200);
    response.end(Buffer.alloc(5_000_000));
  });
  if (!there) return;
  for (const address of [there.address, there.address.replace("object", "said")]) await assert.rejects(all(there.transfer.get(address, 1_000, never)), (error) => isFault(error, "refused"));
  await assert.rejects(there.transfer.put(there.address, pieces(Buffer.alloc(3_000), 1_000), 2_000, never), (error) => isFault(error, "called_off"));
  await assert.rejects(there.transfer.put(there.address, pieces(Buffer.alloc(1_000)), 2_000, never), (error) => isFault(error, "called_off"));
});

test("an unknown certificate and a call that was stopped end it", async (t) => {
  const there = await store(t, (_request, response) => { response.writeHead(200); response.write("a"); });
  if (!there) return;
  await assert.rejects(all(new HttpsTransfer().get(there.address, 10, never)), (error) => isFault(error, "lost"));
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(all(there.transfer.get(there.address, 10, stop.signal)));
});

test("a long transfer doesn't keep what it passed on, and ends at once when it is stopped", async () => {
  setFlagsFromString("--expose_gc");
  let gone = 0;
  const collect = runInNewContext("gc") as () => void, seen = new FinalizationRegistry(() => { gone++; }), limit = new AbortController();
  const source = async function* () { for (let index = 0; index < 400; index++) { const part = new Uint8Array(256 * 1024); seen.register(part, null); yield part; await new Promise((resolve) => setImmediate(resolve)); } await new Promise(() => {}); };
  let had = 0;
  await assert.rejects(async () => {
    for await (const part of until(limit.signal, source())) {
      had += part.byteLength;
      if (had < 400 * 256 * 1024) continue;
      for (let tries = 0; tries < 20 && gone < 300; tries++) { collect(); await new Promise((resolve) => setTimeout(resolve, 5)); }
      assert.ok(gone >= 300, `only ${gone} of 400 parts were let go`);
      setTimeout(() => limit.abort(), 5);
    }
  }, (error) => isFault(error, "unreachable"));
});
