import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { serveDemo } from "./serve.ts";

/** Looks at the screen in a real Chrome, in the room and on the page, and keeps
 * pictures of what it saw. `CHROME` is the browser.
 *
 *     CHROME=google-chrome node lattice/screen/demo/look.ts <three> <pictures>
 */
const [three, out] = process.argv.slice(2);
if (!three || !out) throw new Error("give a folder with three.js, and one for pictures");
mkdirSync(out, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "screen-chrome-")), demo = await serveDemo({ three, paceMs: 900, visitorDelayMs: 4_000 });
const chrome = spawn(process.env["CHROME"] ?? "google-chrome", ["--headless=new", "--no-first-run", "--disable-gpu-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });

type Said = { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } };
let serial = 0;
const waiting = new Map<number, (said: Said) => void>(), faults: string[] = [];
const address = await new Promise<string>((resolve, reject) => {
  let text = "";
  chrome.once("error", reject); chrome.once("exit", (code) => reject(new Error(`Chrome ended with ${code}: ${text.slice(-600)}`)));
  chrome.stderr.on("data", (part) => { text += part; const found = /DevTools listening on (ws:\S+)/.exec(text); if (found) resolve(found[1]!); });
});
const socket = new WebSocket(address);
await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
socket.addEventListener("message", ({ data }) => {
  const said = JSON.parse(String(data)) as Said;
  if (said.id) { waiting.get(said.id)?.(said); waiting.delete(said.id); }
  if (said.method === "Runtime.exceptionThrown") faults.push(JSON.stringify(said.params).slice(0, 600));
});
const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
  const id = ++serial;
  waiting.set(id, (said) => (said.error ? reject(new Error(`${method}: ${said.error.message}`)) : resolve(said.result!)));
  socket.send(JSON.stringify({ id, method, params, sessionId }));
});
async function page(path: string, width: number, height: number) {
  const { targetId } = await call("Target.createTarget", { url: "about:blank" }), { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
  await call("Runtime.enable", {}, sessionId); await call("Page.enable", {}, sessionId);
  await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  await call("Page.navigate", { url: demo.address + path }, sessionId);
  const js = async <T>(expression: string): Promise<T> => { const got = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId) as { result: { value: T }; exceptionDetails?: unknown }; if (got.exceptionDetails) throw new Error(JSON.stringify(got.exceptionDetails).slice(0, 500)); return got.result.value; };
  const until = async (expression: string, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await js<boolean>(`!!(${expression})`).catch(() => false)) return; throw new Error(`never: ${expression}`); };
  const keep = async (name: string) => { const { data } = await call("Page.captureScreenshot", { format: "jpeg", quality: 88 }, sessionId) as { data: string }; writeFileSync(join(out!, name), Buffer.from(data, "base64")); };
  return { js, until, keep, close: () => call("Target.closeTarget", { targetId }) };
}
const said = (what: string) => console.log(`ok: ${what}`);

try {
  await demo.run(["season", "--seed", "71"]);
  const text = 'document.querySelector(".room-screen").innerText';
  {
    const own = await page("/demo/page.html", 900, 900);
    await own.until(`${text}.includes("game  2")`);
    assert.match(await own.js<string>(text), /STAND-IN COMPUTER/); assert.match(await own.js<string>(text), /season --seed 71/);
    await own.keep("page-owner.jpg");
    assert.equal(await own.js("document.documentElement.scrollWidth <= innerWidth"), true);
    said("the owner reads the command and its output on the page"); await own.close();
    const small = await page("/demo/page.html", 320, 700);
    await small.until(`${text}.includes("game  2")`);
    assert.equal(await small.js("document.documentElement.scrollWidth <= innerWidth"), true, "it runs over a small phone");
    await small.keep("page-phone.jpg"); await small.close(); said("it fits a small phone");
  }
  {
    const other = await page("/demo/page.html?as=somebody", 900, 700);
    await other.until(`${text}.includes("keeps its screen to itself")`);
    await sleep(1500);
    assert.doesNotMatch(await other.js<string>(text), /season|game|STAND-IN/); said("anybody else is shown nothing, not even that there is a computer"); await other.close();
    const visitor = await page("/demo/page.html?as=visitor", 900, 700), again = "panel.mount(null), panel.mount(document.getElementById('host'))";
    await visitor.until(`${text}.includes("keeps its screen to itself")`); said("a visitor gets the same word before the owner turns it on");
    demo.choose("activity"); await visitor.js(again); await visitor.until(`${text}.includes("a program")`);
    assert.doesNotMatch(await visitor.js<string>(text), /season|game/); await visitor.keep("page-visitor-activity.jpg"); said("then that work goes on, without a word of it");
    demo.choose("output", ["season", "--seed", "71"]); await sleep(6000);
    assert.doesNotMatch(await visitor.js<string>(text), /season|game/); said("not the output of a command that began before it was picked");
    await demo.run(["season", "--seed", "71"]); await visitor.until(`${text}.includes("game  1")`); await visitor.keep("page-visitor-output.jpg"); said("then one that began after, a little later");
    demo.choose("off"); await visitor.until(`${text}.includes("keeps its screen to itself")`, 3000);
    assert.doesNotMatch(await visitor.js<string>(text), /season|game/); said("and nothing at once when it is turned off"); await visitor.close();
  }
  await demo.run(["season", "--seed", "72"]);
  const room = await page("/demo/room.html?manual", 1280, 720);
  await room.until("window.screen3d && window.draw");
  // It listens once somebody is near enough.
  await room.js("leave(), draw(0)"); await sleep(500);
  assert.equal(await room.js("screen3d.state.live"), false);
  await room.js("place(.6), draw(performance.now() / 1000)"); await room.until("screen3d.state.live");
  const start = Date.now();
  for (const [name, part] of [["room-near-the-door.jpg", 0.35], ["room-on-the-way.jpg", 0.6], ["room-at-the-screen.jpg", 1]] as const) { await room.js(`place(${part}), draw(performance.now() / 1000)`); await sleep(300); await room.js("draw(performance.now() / 1000 + 1)"); await room.keep(name); }
  while (Date.now() - start < 13_000) { await room.js("draw(performance.now() / 1000)"); await sleep(400); }
  assert.equal((await room.js<{ far: boolean }>("screen3d.state")).far, false);
  // Whether there is a picture at all: a surface without one is a single colour.
  const colours = await room.js<number>("(() => { const c = document.createElement('canvas'); c.width = 320; c.height = 180; const x = c.getContext('2d'); x.drawImage(document.querySelector('canvas'), 0, 0, 320, 180); const d = x.getImageData(0, 0, 320, 180).data, s = new Set(); for (let i = 0; i < d.length; i += 4) s.add((d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | d[i + 2] >> 4); return s.size })()");
  assert.ok(colours > 20, `only ${colours} colours`);
  said("the flight up to the screen, readable at its end");
  await room.js("leave(), draw(performance.now() / 1000)"); await room.until("!screen3d.state.live", 3000); said("it lets go of the feed once nobody is near");
  // The same flight as a film. What is on the screen is what the feed said, at its own pace.
  const film = await room.js<string>(`film({ from: ${start}, seconds: 12, flight: 6, fps: 24 })`);
  writeFileSync(join(out, "flight.ivf"), Buffer.from(film, "base64")); said(`a film of it, ${Math.round(film.length * 0.75 / 1024)} KB`);
  await room.close();
  assert.deepEqual(faults, []);
} finally {
  socket.close(); chrome.removeAllListeners("exit");
  await new Promise((resolve) => { chrome.once("exit", resolve); chrome.kill("SIGKILL"); });
  await demo.close(); rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
