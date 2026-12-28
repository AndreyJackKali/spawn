// What a player does wrong and what goes wrong around them, in real Chromium.
// Run after npm run build. Everything stays on this computer.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { assets, chromiumOptions, startHttps } from "./https.mjs";
import edge from "./edge.mjs";
import { createPartner, createSqliteStore } from "../partner/index.mjs";
import { startRuntime, fixtures, shorten } from "./runtime.mjs";

const { dispatch, port, close } = await startHttps();
const { origin, worlds, secrets, env } = fixtures(port);
const closing = [];
let browser;

// Both worlds share one address for SPAWN, so each scenario group picks the
// visit service that its world talks to.
function serve(world, service) {
  const spawn = (req) => edge.fetch(req, { XWIB: service, ASSETS: { fetch: assets } });
  const adapter = createPartner({
    ...world,
    spawnOrigin: origin,
    secret: secrets[world.world],
    store: createSqliteStore(new DatabaseSync(":memory:")),
    fetch: (url, init) => spawn(new Request(url, init)),
  });
  dispatch.set(origin, spawn);
  dispatch.set(world.origin, (req) => adapter.fetch(req));
}

async function player(world, { init } = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 760 } });
  context.setDefaultTimeout(25_000);
  if (init) await context.addInitScript(init);
  const tab = async (url) => {
    const page = await context.newPage();
    const button = (name) => page.getByRole("button", { name, exact: true });
    if (url) await page.goto(url);
    return { page, button, title: (name) => expect(page.getByRole("heading", { name, exact: true })).toBeVisible({ timeout: 25_000 }) };
  };
  const enter = async () => {
    const t = await tab(world.origin + "/");
    await t.page.getByRole("link", { name: "Visit SPAWN", exact: true }).click();
    await t.button("Continue to SPAWN").click();
    await t.button("Enter room 002").click();
    await expect(t.button("Move right")).toBeVisible();
    return t;
  };
  const goHome = async (t) => {
    await t.button("Return").click();
    await t.button("Return to world").click();
    await t.title("Welcome back");
    assert.equal(t.page.url(), world.origin + "/");
  };
  return { context, tab, enter, goHome };
}

const scenarios = {
  async "closed tab, reopened from home"(world) {
    const { enter, tab, goHome } = await player(world);
    const first = await enter();
    await first.page.close();
    const home = await tab(world.origin + "/xwib/resume");
    await home.title("Guest in SPAWN");
    await home.page.getByRole("link", { name: "Reopen SPAWN" }).click();
    await home.button("Resume visit").click();
    await goHome(home);
  },
  async "connection drops in the room"(world) {
    const { context, enter, goHome } = await player(world);
    const t = await enter();
    await context.setOffline(true);
    await expect(t.page.getByRole("alert")).toBeVisible({ timeout: 25_000 }); // at the next status check
    await expect(t.button("Move right")).toHaveCount(0);
    await context.setOffline(false);
    await t.button("Check visit").click();
    await t.button("Resume visit").click();
    await goHome(t);
  },
  async "connection drops on the way home"(world) {
    const { context, enter } = await player(world);
    const t = await enter();
    await t.button("Return").click();
    await context.setOffline(true);
    await t.button("Return to world").click();
    await expect(t.page.getByRole("alert")).toBeVisible();
    await context.setOffline(false);
    await t.button("Check visit").click();
    await t.button("Return").click();
    // Now the answer arrives but the page at home does not.
    let dropped = false;
    await context.route(world.origin + "/xwib/return?*", (route) => {
      if (dropped) return route.continue();
      dropped = true;
      return route.abort("connectionreset");
    });
    await t.button("Return to world").click();
    // Wait for the browser's own error page, or it interrupts the next step.
    await expect.poll(() => t.page.url()).toMatch(/^chrome-error:/);
    assert.ok(dropped);
    await t.page.goto(world.origin + "/xwib/resume");
    await t.title("Return in progress");
    await t.page.getByRole("link", { name: "Reopen SPAWN" }).click();
    await t.button("Return to world").click();
    await t.title("Welcome back");
  },
  async "Back button and an old tab after returning"(world) {
    const { enter, goHome, tab } = await player(world);
    const t = await enter();
    const room = t.page.url();
    await goHome(t);
    const old = await tab(room);
    await expect(old.page.getByText("Your visit has ended.")).toBeVisible();
    await expect(old.button("Move right")).toHaveCount(0);
    await old.button("Return to world").click();
    await old.title("Welcome back");
    // Back to the consent page of the finished visit: nothing left to accept.
    await t.page.goBack();
    await t.title("Welcome back");
    await expect(t.button("Continue to SPAWN")).toHaveCount(0);
  },
  async "two tabs and impatient clicks"(world) {
    const { enter, tab, goHome, context } = await player(world);
    const t = await enter();
    const second = await tab();
    await t.page.bringToFront();
    await second.page.goto(t.page.url());
    // Whichever tab holds the visit, at most one can move the guest.
    await expect(second.page.getByText(/open in another tab|Checking your visit/)).toBeVisible();
    assert.equal(await second.button("Move right").count(), 0);
    await second.page.close();
    await goHome(t);
    await t.page.getByRole("link", { name: "Visit SPAWN", exact: true }).click();
    await t.button("Continue to SPAWN").dblclick();
    await expect(t.button("Enter room 002").or(t.page.getByText("Visit unavailable")).or(t.page.getByText("Ready to enter"))).toBeVisible();
    await t.page.goto(world.origin + "/xwib/resume");
    await t.button("Cancel visit").click();
    await t.title("Visit cancelled");
    await context.close();
  },
};
// The device clock is days out, and jumps while the visitor is in the room.
for (const days of [-400, 400])
  scenarios["device clock " + days + " days out"] = async (world) => {
    const { enter, goHome } = await player(world, {
      init: `{ const now = Date.now, Real = Date; let off = ${days} * 864e5;
        window.jump = (ms) => { off += ms; };
        globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(now() + off); } static now() { return now() + off; } }; }`,
    });
    const t = await enter();
    assert.ok(Math.abs((await t.page.evaluate(() => Date.now())) - Date.now()) > 3e10);
    await t.page.evaluate((ms) => window.jump(ms), days * -2 * 864e5);
    await t.button("Move right").click();
    await expect(t.button("Move right")).toBeVisible();
    await goHome(t);
  };

const only = process.argv[2];
try {
  browser = await chromium.launch(chromiumOptions);
  const [garden, island] = worlds;
  const service = await startRuntime(env);
  closing.push(service);
  serve(garden, service);
  const results = await Promise.allSettled(
    Object.entries(scenarios)
      .filter(([name]) => !only || name.includes(only))
      .map(async ([name, run]) => {
        try {
          await run(garden);
          console.log("OK   " + name);
        } catch (error) {
          console.error("FAIL " + name + "\n" + String(error.message).slice(0, 900));
          throw error;
        }
      }),
  );
  if (!only || "time runs out".includes(only)) {
    const brief = await startRuntime(env, {
      plugins: [shorten({ broker: [["VISIT_MS = 30 * 60_000", "VISIT_MS = 5_000"]] })],
    });
    closing.push(brief);
    serve(island, brief);
    const { enter } = await player(island);
    const t = await enter();
    await expect(t.page.getByText("Your visit has ended.").or(t.page.getByRole("alert"))).toBeVisible({ timeout: 15_000 });
    await expect(t.page.getByRole("alert")).toHaveCount(0); // it ended, nothing failed
    await expect(t.button("Move right")).toHaveCount(0);
    await t.button("Return to world").click();
    await t.title("Welcome back");
    console.log("OK   time runs out in the room");
  }
  if (results.some((r) => r.status === "rejected")) process.exitCode = 1;
} finally {
  await browser?.close();
  for (const service of closing) await service.close();
  await close();
}
