// Installs the packed partner kit in an empty folder, the way a partner would,
// and runs the code printed in its guide without editing it.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare, convertV4MiniflareOptions, build } from "./platform.mjs";
import { shorten } from "./runtime.mjs";

const run = promisify(execFile);
const source = fileURLToPath(new URL("../partner/", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

export async function installKit() {
  const dir = await mkdtemp(resolve(tmpdir(), "xwib-kit-"));
  const { stdout } = await run(npm, ["pack", source, "--json", "--pack-destination", dir], { cwd: dir });
  const packed = JSON.parse(stdout);
  const [{ filename, files, version }] = Array.isArray(packed) ? packed : Object.values(packed);
  await writeFile(resolve(dir, "package.json"), '{"name":"my-world","private":true,"type":"module"}');
  await run(npm, ["install", "./" + filename, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir });
  return {
    dir,
    version,
    files: files.map((f) => f.path).sort(),
    node: (args, options) => run(process.execPath, args, { cwd: dir, ...options }),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}

export async function guideCode(kit, marker) {
  const guide = await readFile(resolve(kit.dir, "node_modules/@xwib/partner/GUIDE.md"), "utf8");
  const blocks = [...guide.matchAll(/```js\n([^]*?)```/g)].map((m) => m[1]).filter((code) => code.includes(marker));
  if (blocks.length !== 1) throw Error("The guide needs one sample with " + marker);
  return blocks[0];
}

// The guide's Worker with a real local D1 database.
export async function startWorker(kit, { secret, reach, changes }) {
  const entry = resolve(kit.dir, "worker.mjs");
  await writeFile(
    entry,
    (await guideCode(kit, "createD1Store")).replace(/^/, 'import { sessionSchema } from "@xwib/partner";\nexport { sessionSchema };\n'),
  );
  const scriptPath = resolve(kit.dir, "worker.out.mjs");
  await build({
    entryPoints: [entry],
    outfile: scriptPath,
    bundle: true,
    format: "esm",
    target: "es2022",
    plugins: changes && [shorten({ partner: changes })],
  });
  // Named exports of a module Worker must be handlers, so keep the default only.
  await writeFile(scriptPath, (await readFile(scriptPath, "utf8")).replace(/\n\s*sessionSchema,?(?=\n)/, ""));
  const world = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      modulesRoot: kit.dir,
      scriptPath,
      cf: false,
      compatibilityDate: "2026-10-01",
      bindings: { PORTAL_SECRET: secret },
      d1Databases: ["PORTAL_DB"],
      outboundService: reach,
    }),
  );
  const { stdout: schema } = await kit.node(["-e", "import('@xwib/partner').then(m => console.log(m.sessionSchema))"]);
  await (await world.getD1Database("PORTAL_DB")).prepare(schema.trim()).run();
  return {
    fetch: (url, init) => world.dispatchFetch(url, { ...init, redirect: "manual" }),
    tidy: async () => (await world.getWorker()).scheduled({ cron: "*/5 * * * *" }),
    close: () => world.dispose(),
  };
}

// The guide's Node server in its own process. Only the address of SPAWN is
// swapped: its requests go to the local visit service in place of the network.
export async function startNode(kit, { secret, reach, preload = "" }) {
  const bridge = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { url, ...init } = JSON.parse(Buffer.concat(chunks));
      const reply = await reach(new Request(url, init));
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      req.socket.destroy();
    }
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  await writeFile(resolve(kit.dir, "server.mjs"), await guideCode(kit, "nodeListener"));
  await writeFile(
    resolve(kit.dir, "preload.mjs"),
    `const send = globalThis.fetch;
globalThis.fetch = (url, { method, headers, body, signal }) =>
  send("http://127.0.0.1:${bridge.address().port}", { method: "POST", signal, body: JSON.stringify({ url, method, headers, body }) });
${preload}
const { Server } = await import("node:http");
const listen = Server.prototype.listen;
Server.prototype.listen = function (port) {
  return listen.call(this, Number(port), "127.0.0.1", () => console.log("port " + this.address().port));
};
`,
  );
  const child = spawn(process.execPath, ["--import", "./preload.mjs", "server.mjs"], {
    cwd: kit.dir,
    env: { PATH: process.env.PATH, PORT: "0", PORTAL_SECRET: secret, PORTAL_FILE: resolve(kit.dir, "guests.sqlite") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise((done, failed) => {
    child.stdout.on("data", (data) => /port (\d+)/.test(data) && done(/port (\d+)/.exec(data)[1]));
    child.once("exit", () => failed(Error("The guide's Node server stopped")));
  });
  return {
    fetch: (url, init) => {
      const { pathname, search } = new URL(url);
      return fetch(`http://127.0.0.1:${port}${pathname}${search}`, { ...init, redirect: "manual" });
    },
    async close() {
      child.kill();
      await once(child, "exit");
      bridge.closeAllConnections();
      bridge.close();
    },
  };
}
