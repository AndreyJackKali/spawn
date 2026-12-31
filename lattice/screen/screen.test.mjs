import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createFeed } from "./feed.mjs";
import { createRoomScreen } from "./hologram.mjs";
import { createScreenPanel } from "./page.mjs";
import { THEME, paint } from "./paint.mjs";
import { ENDS, SCREEN_SCHEMA, STAND_IN, blank, describe, size, span } from "./view.mjs";

const at = "2027-01-04T18:20:11.000Z", now = Date.parse(at);
const command = (over = {}) => ({ title: "npm test", by: "LATCH-03", state: "running", exit_code: null, started_at: "2027-01-04T18:19:00.000Z", ended_at: null, lines: ["ok 1"], ...over });
const view = (over = {}) => ({ schema: SCREEN_SCHEMA, at, seen: "awake", seen_at: at, stand_in: false, commands: [command()], files: [], picture: null, ...over });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test("it says who works on what, for how long and how it ended", () => {
  const busy = describe(view(), { room: "LATCH-03", now });
  assert.deepEqual([busy.state, busy.status, busy.lead.title, busy.lead.time, busy.lead.lines], ["working", "LATCH-03 is working", "npm test", "1 min 11 s", ["ok 1"]]);
  const done = describe(view({ commands: [command({ state: "exited", exit_code: 0, ended_at: "2027-01-04T18:19:05.000Z" })] }), { now });
  assert.deepEqual([done.state, done.lead.status, done.lead.time, done.lead.good], ["ready", "Finished", "5 s", true]);
  const code = describe(view({ commands: [command({ state: "exited", exit_code: 2, ended_at: at })] }), { now }).lead;
  assert.deepEqual([code.status, code.good], ["Ended with code 2", false]);
  assert.equal(describe(view({ commands: [command(), command()] }), { now }).status, "2 commands running");
  assert.deepEqual([span(0, 59_000), span(0, 3_600_000), size(0), size(1536), size(5 * 1024 ** 2)], ["59 s", "1 h 00 min", "0 B", "1.5 KB", "5.0 MB"]);
  assert.deepEqual([size(1023.5 * 1024), size(1023.5 * 1024 ** 2), size(Infinity), size(NaN), size(-10)], ["1.0 MB", "1.0 GB", "0 B", "0 B", "0 B"]);
});

test("stale pictures are hidden when a feed drops live status, and mismatched picture hashes are ignored", async () => {
  const { feed, all } = feedOf();
  feed.start(); await tick(5);
  all[0].say("view", { view: view({ picture: { sha256: "expected-sha" } }) });
  all[0].say("picture", { sha256: "wrong-sha", media_type: "image/png", untrusted_picture: "AAAA" });
  assert.equal(feed.now.picture, null);
  all[0].say("picture", { sha256: "expected-sha", media_type: "image/png", untrusted_picture: 12345 });
  assert.equal(feed.now.picture, null);
  all[0].say("picture", { sha256: "expected-sha", media_type: "image/png", untrusted_picture: "AAAA" });
  assert.equal(feed.now.picture?.sha256, "expected-sha");
  feed.close();

  const nowState = { view: view({ picture: { sha256: "p1" } }), picture: { sha256: "p1", url: "data:image/png;base64,AAAA" }, end: null, live: true, skew: 0 };
  const fakeFeed = { now: nowState, start() {}, stop() {}, close() {} };
  let drawImages = 0;
  const ctx = sheet({ drawImage: () => { drawImages++; } }), canvas = { getContext: () => ctx };
  const T = threeStub(), camera = (z) => ({ getWorldPosition: (into) => { into.set(0, 0, z); return into; } });
  const loadedImages = [];
  const screen = createRoomScreen({
    T, address: () => "", room: "LATCH-03", canvas, feed: () => fakeFeed, now: () => now,
    image: () => { const img = { width: 320, height: 180, onload: null, set src(v) { this._src = v; loadedImages.push(this); } }; return img; },
  });
  loadedImages[0].onload();
  screen.update(camera(2), 1);
  assert.equal(drawImages, 1);
  nowState.live = false;
  screen.update(camera(2), 2);
  assert.equal(drawImages, 1, "stale picture must not be painted while disconnected");
  screen.dispose();
});

test("every state of a computer has its own words, and an unknown one never passes for awake", () => {
  const states = ["awake", "asleep", "preparing", "waiting", "off", "stored", "none", "failed", "unknown", "removed"];
  const said = states.map((seen) => describe(view({ seen, commands: [] }), { now }).status);
  assert.equal(new Set(said).size, states.length);
  assert.equal(describe(view({ seen: "new state", commands: [] }), { now }).status, said[8]);
  assert.equal(describe(view({ seen: "asleep", seen_at: "2027-01-04T18:10:11.000Z", commands: [] }), { now }).since, "10 min 00 s");
  assert.equal(describe(null, { room: "X" }).status, "Connecting");
});

/** Writes down what is drawn, and measures every letter as ten wide. */
function sheet(methods = {}) {
  const drawn = [];
  const ctx = new Proxy({ drawn, ...methods }, { get: (target, name) => target[name] ?? (name === "measureText" ? (text) => ({ width: [...text].length * 10 }) : name === "createLinearGradient" ? () => ({ addColorStop() {} }) : name === "fillText" ? (text) => drawn.push(text) : () => {}), set: () => true });
  return ctx;
}
test("the stand-in's label is in the picture itself, near and far, and only then", () => {
  for (const far of [true, false]) for (const stand_in of [true, false]) {
    const ctx = sheet(); paint(ctx, describe(view({ stand_in }), { now }), { far });
    assert.equal(ctx.drawn.includes(STAND_IN), stand_in);
  }
  const ctx = sheet(); paint(ctx, blank("X", ENDS.off));
  assert.ok(ctx.drawn.includes(ENDS.off));
});
test("a line that is too long is cut to the surface, and files say what happened to them", () => {
  const ctx = sheet(); paint(ctx, describe(view({ commands: [command({ title: "x".repeat(400) })], files: [{ name: "table.csv", change: "added", bytes: 1536, at }] }), { now }));
  assert.ok(ctx.drawn.every((text) => text.length <= 160)); for (const text of ["ok 1", "+", "table.csv", "1.5 KB"]) assert.ok(ctx.drawn.includes(text), text);
});
test("a visitor's view says how many files of which kind, and leaves out what isn't shown", () => {
  const shown = describe(view({ commands: [command({ title: "a program", lines: null })], file_kinds: [{ kind: "tables", count: 2 }] }), { now });
  assert.deepEqual([shown.lead.lines, shown.kinds], [null, ["tables: 2"]]);
  for (const far of [true, false]) { const ctx = sheet(); paint(ctx, shown, { far }); assert.ok(ctx.drawn.includes("a program")); assert.equal(ctx.drawn.includes("tables: 2"), !far); }
});

class Source {
  static all = [];
  constructor(url) { this.url = url; this.calls = {}; this.open = true; Source.all.push(this); }
  addEventListener(name, call) { this.calls[name] = call; }
  close() { this.open = false; }
  say(name, data) { this.calls[name]({ data: JSON.stringify({ schema: SCREEN_SCHEMA, type: name, ...data }) }); }
}
function feedOf(over = {}) {
  Source.all = [];
  const document = Object.assign(new EventTarget(), { hidden: false }), changes = [];
  let ticket = 0;
  const feed = createFeed({ address: async () => `/feed?ticket=${++ticket}`, onChange: (value) => changes.push(structuredClone(value)), EventSource: Source, document, againMs: [5], silentMs: 60, random: () => 0.5, ...over });
  return { feed, document, changes, all: Source.all };
}
test("the feed listens only while it is wanted and seen, with a new ticket each time", async () => {
  const { feed, document, all } = feedOf();
  await tick(5); assert.equal(all.length, 0);
  feed.start(); feed.start(); await tick(5); assert.equal(all.length, 1);
  all[0].say("view", { view: view() }); assert.equal(feed.now.live, true);
  document.hidden = true; document.dispatchEvent(new Event("visibilitychange")); assert.deepEqual([all[0].open, feed.now.live], [false, false]);
  document.hidden = false; document.dispatchEvent(new Event("visibilitychange")); await tick(5); assert.deepEqual(all.map((one) => one.url), ["/feed?ticket=1", "/feed?ticket=2"]);
  feed.stop(); assert.equal(all[1].open, false); await tick(20); assert.equal(all.length, 2);
  feed.close(); feed.start(); await tick(5); assert.equal(all.length, 2);
});
test("a silent or broken feed is tried again, and stops counting as live", async () => {
  const { feed, all } = feedOf({ silentMs: 20 });
  feed.start(); await tick(5); all[0].say("view", { view: view() });
  await tick(40); assert.ok(all.length >= 2); assert.equal(all[0].open, false);
  all.at(-1).calls.error(); assert.equal(feed.now.live, false); await tick(15);
  // What an old connection still says is no news.
  const view_ = feed.now.view; all[0].say("view", { view: view({ seen: "off" }) }); assert.equal(feed.now.view, view_);
  feed.close();
});
test("when it ends, what was shown is dropped, and it isn't tried again by itself", async () => {
  const { feed, all } = feedOf();
  feed.start(); await tick(5); all[0].say("view", { view: view({ picture: { sha256: "a" } }) }); all[0].say("picture", { sha256: "a", media_type: "image/png", untrusted_picture: "AAAA\"><script>" });
  assert.equal(feed.now.picture.url, "data:image/png;base64,AAAAscript");
  all[0].say("picture", { sha256: "b", media_type: "image/svg+xml", untrusted_picture: "AAAA" }); assert.equal(feed.now.picture.sha256, "a");
  all[0].say("end", { reason: "off" }); assert.deepEqual([feed.now.view, feed.now.picture, feed.now.end], [null, null, "off"]);
  await tick(30); assert.equal(all.length, 1); feed.close();
});

/** Just enough of three.js to see what the screen does with it. */
function threeStub() {
  class Thing { constructor(...given) { this.given = given; this.gone = 0; } dispose() { this.gone++; } }
  class Vector3 { constructor(x = 0, y = 0, z = 0) { Object.assign(this, { x, y, z }); } set(x, y, z) { Object.assign(this, { x, y, z }); } distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); } }
  class Mesh { constructor(geometry, material) { Object.assign(this, { geometry, material, position: new Vector3(), rotation: new Vector3(), scale: new Vector3(1, 1, 1) }); } }
  class Group { children = []; add(...more) { this.children.push(...more); } getWorldPosition(into) { into.set(0, 0, 0); return into; } removeFromParent() { this.removed = true; } }
  return { Group, Mesh, Vector3, CanvasTexture: Thing, PlaneGeometry: Thing, RingGeometry: Thing, CylinderGeometry: Thing, MeshBasicMaterial: Thing, Color: Thing };
}
test("a screen in a room listens when somebody comes near, draws only what changed, and lets go", () => {
  const now = { view: null, picture: null, end: null, live: false, skew: 0 }, asked = [], feed = { now, start: () => asked.push("start"), stop: () => asked.push("stop"), close: () => asked.push("close") };
  const T = threeStub(), camera = (z) => ({ getWorldPosition: (into) => { into.set(0, 0, z); return into; } });
  let paints = 0;
  const ctx = sheet({ clearRect: () => { paints++; } }), canvas = { getContext: () => ctx };
  const screen = createRoomScreen({ T, address: () => "", room: "LATCH-03", canvas, feed: () => feed, now: () => Date.parse(at) });
  assert.equal(paints, 1);
  screen.update(camera(40), 1); assert.deepEqual([asked.at(-1), paints], ["stop", 1]);
  screen.update(camera(10), 2); assert.deepEqual([asked.at(-1), screen.state.far], ["start", true]);
  now.view = view(); now.live = true; screen.update(camera(10), 3); assert.equal(paints, 2);
  screen.update(camera(10), 4); assert.equal(paints, 2, "nothing changed");
  screen.update(camera(2), 5); assert.deepEqual([screen.state.far, paints], [false, 3]); assert.ok(ctx.drawn.includes("ok 1"));
  screen.update(camera(5.5), 6); assert.equal(screen.state.far, false, "between the two lines it stays");
  now.live = false; ctx.drawn.length = 0; screen.update(camera(2), 7); assert.ok(!ctx.drawn.includes("ok 1"), "old output passed for live");
  screen.dispose(); assert.equal(asked.at(-1), "close"); assert.ok(screen.object.removed); assert.ok(screen.object.children.every((one) => one.geometry.gone && one.material.gone));
  const before = asked.length; screen.update(camera(2), 9); assert.equal(asked.length, before);
});

test("moving out of listening range clears the last screenshot from the canvas", () => {
  const picture = { sha256: "p1", url: "data:image/png;base64,AAAA" };
  const state = { view: view({ picture }), picture, end: null, live: true, skew: 0 };
  const feed = { now: state, start() {}, stop() { state.live = false; }, close() {} };
  const calls = [], ctx = sheet({ clearRect: () => calls.push("clearRect"), drawImage: () => calls.push("drawImage") });
  const image = { width: 320, height: 180 }, camera = (z) => ({ getWorldPosition: (into) => { into.set(0, 0, z); return into; } });
  const screen = createRoomScreen({
    T: threeStub(), address: () => "", room: "LATCH-03", canvas: { getContext: () => ctx },
    feed: () => feed, now: () => now, image: () => image,
  });
  image.onload();
  screen.update(camera(2), 1);
  assert.equal(calls.at(-1), "drawImage");
  calls.length = 0;
  screen.update(camera(17), 1.1);
  assert.equal(screen.state.live, false);
  assert.deepEqual(calls, ["clearRect"]);
  screen.update(camera(17), 2);
  assert.deepEqual(calls, ["clearRect"], "staying out of range needs no further repaint");
  screen.dispose();
});

test("a screen that ended comes back: a full room by itself, a long look after a step, and any after a walk away", () => {
  const now = { view: null, picture: null, end: null, live: false, skew: 0 }, feed = { now, starts: 0, start() { this.starts++; now.end = null; }, stop() {}, close() {} };
  const T = threeStub(), camera = (z) => ({ getWorldPosition: (into) => { into.set(0, 0, z); return into; } });
  const screen = createRoomScreen({ T, address: () => "", room: "LATCH-03", canvas: { getContext: () => sheet() }, feed: () => feed, now: () => Date.parse(at) });
  const starts = (end, ...steps) => { now.end = end; feed.starts = 0; for (const [z, seconds] of steps) screen.update(camera(z), seconds); return feed.starts; };
  assert.equal(starts("full", [5, 100], [5, 129]), 0); assert.equal(starts("full", [5, 131]), 1);
  assert.equal(starts("time", [5, 200], [5, 900], [5.3, 901]), 0); assert.equal(starts("time", [5.6, 902]), 1);
  assert.equal(starts("off", [5, 1000], [9, 5000]), 0, "nobody who may not look asks again and again");
  assert.equal(starts("off", [40, 5001]), 0); assert.equal(starts("off", [5, 5002]), 1);
  // The room is kept for later, and whoever comes back stands where they stood.
  for (const end of ["off", "time", "full"]) { assert.equal(starts(end, [5, 6000]), 0); screen.pause(); assert.equal(starts(end, [5, 6001]), 1, end); }
});

test("nothing in the browser's part can send, run or write markup", () => {
  for (const name of ["feed.mjs", "view.mjs", "paint.mjs", "hologram.mjs", "page.mjs"]) {
    const source = readFileSync(new URL(name, import.meta.url), "utf8");
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacent|document\.write|\beval\b|new Function|\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|<input|"input"|"textarea"|contentEditable/, name);
  }
  assert.equal(typeof createScreenPanel, "function"); assert.ok(Object.isFrozen(THEME));
});

/** Small DOM surface for the page's focus lifecycle; the browser probe also exercises native focus. */
function screenPanelFocusFixture() {
  const document = { activeElement: null };
  class Element {
    constructor() { this.children = []; this.parentNode = null; this.dataset = {}; this.textContent = ""; this.hidden = false; this.scrollHeight = 10; this.scrollTop = 0; this.clientHeight = 10; }
    setAttribute() {}
    removeAttribute() {}
    addEventListener() {}
    append(...children) { for (const one of children) { one.remove(); one.parentNode = this; this.children.push(one); } }
    replaceChildren(...children) { for (const one of [...this.children]) one.remove(); this.append(...children); }
    remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((one) => one !== this); this.parentNode = null; } }
    contains(one) { return one === this || this.children.some((child) => child.contains(one)); }
    focus() { if (!this.hidden) document.activeElement = this; }
  }
  document.createElement = () => new Element();
  document.body = new Element();
  const host = new Element(), replacement = new Element(), outside = new Element();
  document.body.append(host, replacement, outside);
  const state = { view: view(), end: null, live: true, skew: 0, picture: null };
  let change;
  const feed = { now: state, start() {}, stop() {}, close() {} };
  const panel = createScreenPanel({ room: "LATCH-03", document, feed: ({ onChange }) => { change = onChange; return feed; }, now: () => now });
  panel.mount(host);
  const output = panel.root.children.find((one) => one.className === "room-screen-output"), again = panel.root.children.find((one) => one.className === "room-screen-again");
  return { document, host, replacement, outside, panel, output, again, state, change: () => change() };
}

test("a screen panel retains local focus when a focused output or resume control becomes hidden", () => {
  const { document, panel, state, output, again, outside, change } = screenPanelFocusFixture();
  try {
    output.focus(); state.view = view({ commands: [command({ lines: ["new"] })] }); change();
    assert.equal(document.activeElement, output, "visible focused output must stay focused");
    state.live = false; change(); assert.equal(output.hidden, true);
    assert.equal(document.activeElement, panel.root, "hidden output must give focus to the visible panel");
    state.end = "time"; change(); again.focus();
    state.end = null; change(); assert.equal(again.hidden, true);
    assert.equal(document.activeElement, panel.root, "hidden resume control must give focus to the visible panel");
    state.live = true; change(); outside.focus(); state.live = false; change();
    assert.equal(document.activeElement, outside, "updates must not take unrelated focus");
  } finally { panel.close(); }
});

test("screen panel remount returns focus only to a visible retained control", () => {
  const { document, panel, state, output, host, replacement, change } = screenPanelFocusFixture();
  try {
    output.focus();
    const retained = panel.beforeRender(); host.replaceChildren();
    state.live = false; change(); panel.mount(replacement, retained);
    assert.equal(document.activeElement, panel.root, "do not restore focus into hidden output");
    state.live = true; change(); output.focus();
    const visible = panel.beforeRender(); replacement.replaceChildren(); panel.mount(host, visible);
    assert.equal(document.activeElement, output, "visible retained focus is unchanged");
  } finally { panel.close(); }
});

test("a screen panel does not overwrite focus transferred by a host during a draw", () => {
  const { document, panel, state, output, outside, change } = screenPanelFocusFixture();
  try {
    let hidden = output.hidden;
    Object.defineProperty(output, "hidden", { get: () => hidden, set: (value) => { hidden = value; if (value) outside.focus(); } });
    output.focus(); state.live = false; change();
    assert.equal(document.activeElement, outside, "preserve focus explicitly moved during hiding");
  } finally { panel.close(); }
});
