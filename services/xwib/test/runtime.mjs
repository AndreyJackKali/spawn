import { Miniflare, convertV4MiniflareOptions, build } from "./platform.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { random } from "../broker.mjs";

export function fixtures(port = "") {
  const at = (name) => "https://" + name + ".xwib.test" + (port ? ":" + port : "");
  const origin = at("spawn");
  const worlds = ["garden", "island"].map((world, i) => ({
    world,
    label: ["Water Garden", "Fern Island"][i],
    origin: at(world),
    admit: true,
  }));
  const secrets = Object.fromEntries(worlds.map((w) => [w.world, random()]));
  const env = {
    XWIB_ORIGIN: origin,
    XWIB_ROUTES: JSON.stringify(worlds),
    XWIB_SECRETS: JSON.stringify(secrets),
  };
  return { origin, worlds, secrets, env };
}

// Shortened leases let a rehearsal wait for a real expiry in the real runtime.
// Patch only the listed constants and fail if one of them has moved.
export const shorten = (changes) => ({
  name: "shorten",
  setup(build) {
    build.onLoad({ filter: /(?:visit|partner\/index|xwib.partner.index)\.mjs$/ }, async ({ path }) => {
      let contents = await readFile(path, "utf8");
      for (const [from, to] of changes[path.endsWith("visit.mjs") ? "broker" : "partner"] ?? []) {
        if (contents.split(from).length !== 2) throw Error("Cannot shorten " + from);
        contents = contents.replace(from, to);
      }
      return { contents, loader: "js" };
    });
  },
});

export async function startRuntime(env, { limits = {}, plugins } = {}) {
  const dir = await mkdtemp(resolve(tmpdir(), "xwib-"));
  const scriptPath = resolve(dir, "portals.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../worker.mjs", import.meta.url))],
    outfile: scriptPath,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    plugins,
  });
  let runtime;
  async function boot() {
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        host: "127.0.0.1",
        port: 0,
        inspectorPort: 0,
        modules: true,
        modulesRoot: dir,
        cf: false,
        scriptPath,
        compatibilityDate: "2026-10-01",
        bindings: env,
        ratelimits: {
          VISITOR_LIMIT: { namespace_id: "1", simple: { limit: limits.visitor ?? 10_000, period: 60 } },
          PARTNER_LIMIT: { namespace_id: "2", simple: { limit: limits.partner ?? 10_000, period: 60 } },
        },
        durableObjects: { VISITS: { className: "GuestVisit", useSQLite: true } },
        resourcePersistencePath: resolve(dir, "visits"),
        outboundService: () => {
          throw Error("Unexpected outbound request");
        },
      }),
    );
    await runtime.ready;
  }
  try {
    await boot();
  } catch (err) {
    await runtime?.dispose();
    throw err;
  }
  return {
    async fetch(request) {
      const resp = await runtime.dispatchFetch(request.url, {
        headers: Object.fromEntries(request.headers),
        method: request.method,
        redirect: "manual",
        body: request.body ? new Uint8Array(await request.arrayBuffer()) : undefined,
      });
      const headers = new Headers(resp.headers);
      headers.delete("set-cookie");
      for (const c of resp.headers.getSetCookie()) headers.append("set-cookie", c);
      return new Response(await resp.arrayBuffer(), { status: resp.status, headers });
    },
    async restart() {
      await runtime.dispose();
      await boot();
    },
    async close() {
      await runtime.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
