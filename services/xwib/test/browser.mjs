// Local-only HTTPS, three different hosts, actual dist and real SQLite DOs.
// Run from the package root after npm run build. No account or live service.
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, extname, sep } from "node:path";
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { explore } from "./scenario.mjs";
import edge from "./edge.mjs";
import { createMemoryStore, createPartner } from "../partner/index.mjs";
import { startRuntime, fixtures } from "./runtime.mjs";

const interactive = process.argv.includes("--interactive");
const dist = resolve("dist");
const out = resolve("test-results/xwib");
await mkdir(out, { recursive: true });
const types = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};
async function assets(request) {
  const { pathname } = new URL(request.url);
  const path = resolve(
    dist,
    "." + pathname + (pathname.endsWith("/") ? "index.html" : ""),
  );
  if (!path.startsWith(dist + sep)) return new Response(null, { status: 404 });
  try {
    return new Response(await readFile(path), {
      headers: {
        "content-type": types[extname(path)] || "application/octet-stream",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}

const dir = await mkdtemp(resolve(tmpdir(), "xwib-https-"));
const key = resolve(dir, "key.pem");
const cert = resolve(dir, "cert.pem");
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=*.xwib.test",
    "-keyout",
    key,
    "-out",
    cert,
  ],
  { stdio: "ignore" },
);
const dispatch = new Map();
const server = createServer(
  { key: await readFile(key), cert: await readFile(cert) },
  async (req, res) => {
    try {
      const origin = "https://" + req.headers.host;
      const handler = dispatch.get(origin);
      if (!handler || !req.url.startsWith("/") || req.url.startsWith("//"))
        return res.writeHead(404).end();
      const request = new Request(origin + req.url, {
        method: req.method,
        headers: req.headers,
        ...(["GET", "HEAD"].includes(req.method)
          ? {}
          : { body: req, duplex: "half" }),
      });
      const response = await handler(request);
      res.statusCode = response.status;
      for (const [k, v] of response.headers)
        if (k !== "set-cookie") res.setHeader(k, v);
      res.setHeader("set-cookie", response.headers.getSetCookie());
      res.end(new Uint8Array(await response.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  },
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { origin, worlds, secrets, env } = fixtures(server.address().port);
let runtime, browser;
try {
  runtime = await startRuntime(env);
  const spawn = (req) =>
    edge.fetch(req, { XWIB: runtime, ASSETS: { fetch: assets } });
  dispatch.set(origin, spawn);
  for (const world of worlds) {
    const adapter = createPartner({
      ...world,
      spawnOrigin: origin,
      secret: secrets[world.world],
      store: createMemoryStore(),
      fetch: (url, init) => spawn(new Request(url, init)),
    });
    dispatch.set(world.origin, (req) => adapter.fetch(req));
  }
  const staticSite = origin.replace("spawn.", "static.");
  dispatch.set(
    staticSite,
    () =>
      new Response(
        '<!doctype html><html lang="en"><title>Static portal</title><a href="' +
          origin +
          '/world/portal?mode=preview" rel="noopener noreferrer" target="_blank">Visit SPAWN</a></html>',
        { headers: { "content-type": "text/html" } },
      ),
  );
  browser = await chromium.launch({
    headless: !interactive,
    executablePath: process.env.XWIB_CHROMIUM || undefined,
    args: [
      "--host-resolver-rules=MAP *.xwib.test 127.0.0.1",
      "--no-proxy-server",
      "--enable-unsafe-swiftshader",
    ],
  });
  if (interactive) {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: null,
    });
    await context.route("**/*", (r) =>
      dispatch.has(new URL(r.request().url()).origin)
        ? r.continue()
        : r.abort(),
    );
    for (const host of [staticSite, ...worlds.map((w) => w.origin)]) {
      const page = await context.newPage();
      await page.goto(host);
    }
    console.log(
      "Two registered worlds and a static page are open. Close the test browser to finish.",
    );
    await new Promise((done) => browser.once("disconnected", done));
  } else {
    for (const [i, world] of worlds.entries()) {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: i
          ? { width: 390, height: 844 }
          : { width: 1440, height: 900 },
        isMobile: !!i,
        hasTouch: !!i,
        reducedMotion: i ? "reduce" : "no-preference",
      });
      const page = await context.newPage();
      const failed = [];
      page.setDefaultTimeout(20000);
      page.on("requestfailed", (r) =>
        console.error(
          "Request failed",
          new URL(r.url()).pathname,
          r.failure()?.errorText,
        ),
      );
      page.on("pageerror", (err) => failed.push(err.message.slice(0, 100)));
      page.on("response", (r) => {
        if (r.status() >= 400 && !r.url().endsWith("/favicon.ico"))
          failed.push([r.status(), new URL(r.url()).pathname]);
      });
      await context.route("**/*", (route) => {
        const u = new URL(route.request().url());
        if (!dispatch.has(u.origin) || /\/(?:api|ws)\//.test(u.pathname)) {
          failed.push("unexpected request " + u.pathname);
          return route.abort();
        }
        return route.continue();
      });
      const button = (name) => page.getByRole("button", { name, exact: true });
      const snap = async (name) =>
        page.screenshot({
          path: resolve(out, world.world + "-" + name + ".png"),
        });
      const enter = async () => {
        await page.goto(world.origin + "/");
        await page
          .getByRole("link", { name: "Visit SPAWN", exact: true })
          .click();
        await snap("partner");
        await button("Continue to SPAWN").click();
        await expect(button("Enter room 002")).toBeEnabled({ timeout: 30000 });
        const landing = new URL(page.url());
        assert.equal(landing.origin, origin);
        assert.equal(landing.pathname, "/world/portal");
        assert.deepEqual([...landing.searchParams.keys()], ["visit"]);
        await expect(page.getByText(world.label, { exact: true })).toBeVisible({
          timeout: 20000,
        });
      };
      try {
        await enter();
        await snap("consent");
        await explore({ page, world, button, snap, i });
        await button("Return to world").click();
        await expect(
          page.getByRole("heading", { name: "Welcome back" }),
        ).toBeVisible({
          timeout: 20000,
        });
        assert.equal(page.url(), world.origin + "/");
        await enter();
        await button("Cancel visit").click();
        await expect(
          page.getByRole("heading", { name: "Visit cancelled" }),
        ).toBeVisible({
          timeout: 20000,
        });
        assert.equal(page.url(), world.origin + "/");
        if (!i) {
          const opened = context.waitForEvent("page");
          await page
            .getByRole("link", { name: "Preview room 002 in a new tab" })
            .click();
          const preview = await opened;
          await preview.waitForURL(origin + "/world/portal?mode=preview");
          assert.equal(
            await preview.evaluate(() => window.opener === null),
            true,
          );
          await preview.close();
          assert.equal(page.url(), world.origin + "/");
        }
        assert.deepEqual(failed, []);
        console.log(world.world, "round trip and cancelled visit passed");
      } catch (e) {
        await snap("error");
        console.error(
          "Browser stage",
          new URL(page.url()).pathname,
          await page.locator("body").innerText(),
          failed,
        );
        throw e;
      } finally {
        await context.close();
      }
    }
    // No server or registration on the fourth site. The original tab survives.
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 920, height: 680 },
    });
    dispatch.set(origin, (req) =>
      edge.fetch(req, { XWIB_PREVIEW: "1", ASSETS: { fetch: assets } }),
    );
    const calls = [];
    await context.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (!dispatch.has(u.origin) || u.pathname.startsWith("/xwib/")) {
        calls.push(u.pathname);
        return route.abort();
      }
      return route.continue();
    });
    const original = await context.newPage();
    await original.goto(staticSite);
    const opening = context.waitForEvent("page", { timeout: 15000 });
    await original.getByRole("link", { name: "Visit SPAWN" }).click();
    const tab = await opening;
    const action = (name) => tab.getByRole("button", { name, exact: true });
    await action("Enter room 002").click({ timeout: 30000 });
    assert.equal(await tab.evaluate(() => window.opener === null), true);
    await action("Return").click();
    const closing = tab.waitForEvent("close", { timeout: 15000 });
    await action("Close tab").click();
    await closing;
    assert.equal(original.url(), staticSite + "/");
    assert.deepEqual(calls, []);
    assert.equal((await context.cookies()).length, 0);
    console.log(
      "static visit closed, original page retained, no cookies or broker calls",
    );
    await context.close();
  }
} finally {
  await browser?.close();
  await runtime?.close();
  server.close();
  await rm(dir, { force: true, recursive: true });
}
