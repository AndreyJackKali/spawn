import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CONFORMANCE } from "../src/conformance.ts";
import { Driver } from "../src/drive.ts";
import { startHost } from "../src/main.ts";
import { measure } from "../src/measure.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { TESTED_VIRTAX, VirtaxProvider } from "../src/providers/virtax.ts";
import { qualify } from "../src/qualify.ts";
import { readStart, startOnVirtax } from "../src/start.ts";
import { PortsBench } from "../src/testing/host-bench.ts";
import { clearTrials, serverBench } from "../src/testing/server-bench.ts";
import { wirePlane } from "../src/testing/virtax-wire.ts";
import { FileToolsets, type Toolset } from "../src/toolsets.ts";

/* The tools of the first hours of a server, `docs/virtax-server.md`. */
const installed = await import("virtax/testing").then(() => true, () => false);
const skip = !installed && !process.env["CI"] ? "virtax isn't installed (npm ci)" : false;
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DIGEST = "sha256:" + "7".repeat(64), IMAGE = `registry.example/base@${DIGEST}`;
const SET: Toolset = { id: "base", version: 1, image: IMAGE, size: "small", boot_disk_gib: 8, provides: [], sites: [], restart: [], review: { state: "reviewed" } };
const spec = (computer_id: string) => ({ computer_id, generation: 1, toolset: { id: "base", version: 1, digest: DIGEST }, image: IMAGE, size: "small" as const, boot_disk_bytes: 8 * 1024 ** 3, workspace_bytes: 5 * 1024 ** 3, workspace: "empty" as const });
const folder = (t: TestContext) => { const dir = mkdtempSync(join(tmpdir(), "first-")); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test("the suite runs on one server again and again, and leaves nothing on it", { skip }, async (t) => {
  const { client, now, pass, close } = await wirePlane(), lines: Record<string, unknown>[] = [], images = new Set<string>();
  t.after(close);
  // What an earlier run that was broken off left goes first.
  await client.network.create({ name: "left", labels: { "spawn.trial": "old", "spawn.computer": "cmp_old" } });
  await client.network.create({ name: "somebody" });
  const seen = client.disk.fromImage;
  const watching = new Proxy(client, { get: (thing, key) => key === "disk" ? new Proxy(thing.disk, { get: (disk, name) => name === "fromImage" ? (image: string, more: never) => { images.add(image); return seen(image, more); } : Reflect.get(disk, name) }) : Reflect.get(thing, key) });
  assert.equal(await qualify(watching, { image: IMAGE, say: (line) => lines.push(line), bench: () => ({ now, pass, tested: ["fake"] }) }), true, JSON.stringify(lines.filter((line) => line["passed"] === false)));
  assert.equal(lines[0]!["cleared"], 1);
  assert.deepEqual(lines.at(-1), { what: "summary", passed: CONFORMANCE.length, of: CONFORMANCE.length });
  assert.deepEqual([...images], [IMAGE], "a computer was made from another image than the server's own");
  assert.deepEqual([await client.machine.list(), await client.disk.list(), await client.point.list(), (await client.network.list()).map((one) => one.name)], [[], [], [], ["somebody"]]);
});

test("the suite doesn't start beside computers, and its clearing up doesn't touch one", { skip }, async (t) => {
  const { client, now, pass, close } = await wirePlane(), provider = new VirtaxProvider(client, { now, tested: ["fake"] }), id = "cmp_" + "a".repeat(24);
  t.after(close);
  await provider.ensure(spec(id), "op_" + "a".repeat(24));
  await assert.rejects(qualify(client, { image: IMAGE, say: () => {} }), /has computers/);
  await assert.rejects(measure(provider, SET, { rounds: 1, held: 0, fill: 0, say: () => {} }), /has computers/);
  assert.equal(await clearTrials(client), 0);
  // Should somebody make one while the suite runs, it isn't seen, and no clean-up of the suite's takes it.
  const bench = serverBench(client, { now, pass, tested: ["fake"] });
  assert.deepEqual(await bench.provider.list(), []);
  bench.pass(20 * 60_000);
  assert.equal(await bench.provider.sweep(() => null, 15 * 60_000), 0);
  await bench.close();
  assert.equal((await provider.observe(id))!.state, "running");
});

test("one case that fails is told, and the others still run", async () => {
  // Nothing at all works here.
  const client = { machine: { list: async () => [] }, disk: { list: async () => [] }, network: { list: async () => [] }, point: { list: async () => [] }, cluster: { version: async () => ({ build: "9.9.9", differing: [] }) } } as never, lines: Record<string, unknown>[] = [];
  assert.equal(await qualify(client, { image: IMAGE, only: "a command", say: (line) => lines.push(line) }), false);
  const cases = lines.filter((line) => "case" in line);
  assert.ok(cases.length > 2 && cases.every((line) => line["passed"] === false && typeof line["failed"] === "string"));
  assert.equal(lines[0]!["supported"], false);
  assert.equal(await qualify(client, { image: IMAGE, only: "no such case", say: () => {} }), false, "nothing was run, so nothing passed");
});

test("measuring goes on when one part fails, and cleans up", async () => {
  const server = new MemoryServer(), lines: Record<string, unknown>[] = [];
  await measure(new MemoryProvider(server), SET, { rounds: 2, held: 1024 ** 2, fill: 0, say: (line) => lines.push(line) });
  const made = lines.find((line) => line["what"] === "new computer from the image: summary");
  assert.equal(made?.["rounds"], 2);
  // Its smoke test can't pass here, so there is no template, and no time may stand under that name.
  assert.ok(lines.some((line) => line["what"] === "template" && "failed" in line));
  assert.ok(lines.some((line) => line["what"] === "new computer from the template" && line["failed"] === "there is no template"));
  // The stand-in has no Python, so this part can't work. It says so, and what comes after it still runs.
  assert.ok(lines.some((line) => line["what"] === "sleep" && "failed" in line));
  assert.deepEqual(lines.at(-1), { what: "cleaned up", removed: (lines.at(-1) as { removed: number }).removed, left: 0 });
  assert.equal(server.machines.size, 0);
});

test("a host on virtax needs its key, a reviewed tool set and a version that was tested", async (t) => {
  const dir = folder(t), base = { server: "srv_one", listen: { address: "127.0.0.1", port: 0 }, journal: join(dir, "j.db"), signing_keys: { a: "x" }, tls: { key_file: "k", cert_file: "c" }, gateway: { control: "/run/g", address: "http://10.64.0.10" } };
  const good = { ...base, virtax: { endpoint: "control.test", api_key_file: join(dir, "key") }, toolsets: join(dir, "sets") };
  assert.throws(() => readStart(base)); assert.throws(() => readStart({ ...good, toolsets: undefined })); assert.throws(() => readStart({ ...good, virtax: { endpoint: "x" } }));
  mkdirSync(join(dir, "sets", "base.v1"), { recursive: true }); writeFileSync(join(dir, "key"), "test-only\n");
  const put = (over: object) => writeFileSync(join(dir, "sets", "base.v1", "toolset.json"), JSON.stringify({ schema: "spawn.toolset.v1", ...SET, ...over }));
  put({ image: null, review: { state: "proposed" } });
  await assert.rejects(startOnVirtax(readStart(good)), /no reviewed tool set/);
  if (skip) return;
  put({});
  const { close } = await wirePlane();
  t.after(close);
  await assert.rejects(startOnVirtax(readStart(good), { tested: ["0.0.1"] }), /was not tested with this host/);
});

function certificate(dir: string): { key_file: string; cert_file: string } | null {
  const key_file = join(dir, "test-key"), cert_file = join(dir, "test-cert");
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key_file, "-out", cert_file, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" }); } catch { return null; }
  return { key_file, cert_file };
}
const freePort = () => new Promise<number>((resolve) => { const one = createServer().listen(0, "127.0.0.1", () => { const { port } = one.address() as { port: number }; one.close(() => resolve(port)); }); });
test("a computer is made, used, put to sleep and removed from a terminal", async (t) => {
  const dir = folder(t), tls = certificate(dir), port = await freePort();
  if (!tls) return t.skip("there is no openssl here");
  const signing = await Driver.keys(dir);
  await assert.rejects(Driver.keys(dir), /EEXIST/, "it wrote over a key");
  const ports = new PortsBench();
  const { stop } = await startHost({ server: "srv_first", listen: { address: "127.0.0.1", port }, journal: join(dir, "journal.db"), signing_keys: { "spawn-1": signing }, tls, gateway: { control: join(dir, "none"), address: "http://10.64.0.10" } }, new MemoryProvider(new MemoryServer()), ports);
  t.after(stop);
  writeFileSync(join(dir, "host.json"), JSON.stringify({ server: "srv_first", address: `https://localhost:${port}`, ca_file: tls.cert_file, toolset: { id: "base", version: 1, digest: "sha256:" + "1".repeat(64) } }));
  const driver = new Driver(dir);
  driver.rooms["lobby"] = { computer_id: "cmp_" + "b".repeat(24), generation: 1, sites: [] };
  assert.equal((await driver.want("lobby", "awake", "empty")).report.seen, "awake");
  await driver.lease();
  let text = "";
  await driver.start("lobby", ["echo", "hello"]);
  // A second terminal reads on from what the first one kept.
  assert.equal((await new Driver(dir).read("lobby", (part) => { text += part.toString(); }, true)).state, "exited");
  assert.equal(text, "hello\n");
  assert.equal((await driver.want("lobby", "asleep")).report.seen, "asleep");
  assert.equal((await driver.want("lobby", "removed")).report.seen, "removed");
  await assert.rejects(driver.want("nobody", "awake"), /there is no nobody/);
});

test("the host starts on virtax from one settings file, and says how it is", { skip }, async (t) => {
  const dir = folder(t), tls = certificate(dir), port = await freePort(), { close } = await wirePlane();
  t.after(close);
  if (!tls) return t.skip("there is no openssl here");
  mkdirSync(join(dir, "sets", "base.v1"), { recursive: true });
  writeFileSync(join(dir, "sets", "base.v1", "toolset.json"), JSON.stringify({ schema: "spawn.toolset.v1", ...SET })); writeFileSync(join(dir, "key"), "test-only\n");
  const settings = { server: "srv_first", listen: { address: "127.0.0.1", port }, journal: join(dir, "journal.db"), signing_keys: { "spawn-1": await Driver.keys(dir) }, tls, gateway: { control: join(dir, "none"), address: "http://10.64.0.10" }, virtax: { endpoint: "control.test", api_key_file: join(dir, "key") }, toolsets: join(dir, "sets") };
  const { stop } = await startOnVirtax(readStart(settings), { tested: ["fake"] });
  writeFileSync(join(dir, "host.json"), JSON.stringify({ server: "srv_first", address: `https://localhost:${port}`, ca_file: tls.cert_file, toolset: { id: "base", version: 1, digest: DIGEST } }));
  try {
    const health = await new Driver(dir).call("GET", "/v1/health") as { provider: { name: string }; computers: number };
    assert.deepEqual([health.provider.name, health.computers], ["virtax", 0], JSON.stringify(health));
  } finally { await stop(); }
});

/** Every file of this repository that a program needs, by following its imports. Types leave nothing behind. */
function needs(file: string, found = new Set<string>()): Set<string> {
  if (found.has(file)) return found;
  found.add(file);
  for (const [, names, path] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)from\s+"(\.[^"]+)";/gm)) if (names) needs(resolve(dirname(file), path!), found);
  return found;
}
test("the gateway's image holds every file that the gateway needs, and no other source", () => {
  const recipe = readFileSync(join(ROOT, "services/computer-gateway/Dockerfile"), "utf8").split(/^FROM scratch$/m)[1]!;
  const copied = [...recipe.matchAll(/^COPY (\S+) (\/app\/\S+)$/gm)].map(([, from, to]) => { assert.equal(to, `/app/${from}`, "it has to keep its place"); return from!; });
  const needed = [...needs(join(ROOT, "services/computer-gateway/src/main.ts"))].map((path) => relative(ROOT, path));
  for (const path of needed) assert.ok(copied.some((one) => path === one || path.startsWith(`${one}/`)), `${path} is missing`);
  for (const one of copied) if (!one.endsWith("package.json")) assert.ok(needed.some((path) => path === one || path.startsWith(`${one}/`)), `${one} isn't needed`);
});

test("the example settings fit each other and the code", () => {
  const deploy = (name: string) => readFileSync(join(ROOT, "services/computer-host/deploy", name), "utf8"), cluster = deploy("cluster.toml"), unit = deploy("spawn-host.service");
  const settings = readStart(JSON.parse(deploy("host.json").replace("SERVER_ID", "srv_one")));
  assert.equal(/^version = "([^"]+)"/m.exec(cluster)?.[1], TESTED_VIRTAX.at(-1));
  assert.equal(settings.gateway.address, `http://${/^# at = "([^"]+)"/m.exec(cluster)?.[1]}`);
  assert.equal(settings.gateway.control, /control = "([^"]+)"/.exec(cluster)?.[1]);
  assert.ok(settings.journal.startsWith(`/var/lib/${/^StateDirectory=(.+)$/m.exec(unit)?.[1]}/`), "the host may write nowhere else");
  assert.ok(unit.includes("src/start.ts /etc/spawn/host.json"));
  // Nobody may think that one of these can be used as it is.
  for (const word of ["ADDRESS", "PUBLIC_KEY"]) assert.ok(deploy("host.json").includes(word));
  for (const word of ["ADDRESS", "CARD", "SSH_USER", "POOL"]) assert.ok(cluster.includes(word));
});
