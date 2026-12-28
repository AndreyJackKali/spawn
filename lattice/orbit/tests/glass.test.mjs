import assert from "node:assert/strict";
import test from "node:test";
import { CONSOLE, RING, TABS, consoleArc, keyPlace, ledBar, mapPin, phoneShell, tabRing, wings } from "../lib/orbit_hologram_chrome.js";

const labels = html => [...html.matchAll(/<span>([^<]+)<\/span><\/button>/g)].map(m => m[1]);

test("the eight tabs keep the same order and active key on one or two tiers", () => {
  const eight = ["HOME", "WORKSPACE", "BACKROOMS", "MAP", "ASK", "STUDIO", "VAULT", "BALANCE"];
  for (const narrow of [false, true]) {
    const html = tabRing("Map", narrow);
    assert.deepEqual(labels(html), eight);
    assert.equal(html.match(/aria-current="page"/g).length, 1);
    assert.match(html, /data-nav="Map" aria-current="page"/);
  }
  assert.equal(TABS.length, 8);
  assert.deepEqual(labels(consoleArc("Club", false)), CONSOLE.map(([, label]) => label));
});

test("the keys cover their wall edge to edge and hang lowest in the middle", () => {
  for (const n of [4, 8]) {
    let edge = 0;
    for (let i = 0; i < n; i++) {
      const key = keyPlace(i, n);
      assert.ok(Math.abs(key.left - edge) < 1e-9);
      assert.ok(key.drop >= 0 && key.drop <= 1);
      assert.ok(Math.abs(key.drop - keyPlace(n - 1 - i, n).drop) < 1e-9);
      assert.ok(Math.abs(key.tilt + keyPlace(n - 1 - i, n).tilt) < 1e-9);
      edge = key.left + key.width;
    }
    assert.ok(Math.abs(edge - 100) < 1e-9);
    assert.ok(keyPlace(n / 2, n).drop > keyPlace(0, n).drop);
  }
  for (const [drop, width] of [[RING.sag, 816], [RING.narrowSag, 375]]) {
    assert.ok(Math.abs(drop / width - .032) < .001, "one slope serves both widths");
  }
});

test("every campus size keeps its map labels apart on desktop and phone", () => {
  for (const [width, height] of [[403, 364], [366, 250]]) for (let n = 5; n <= 14; n++) {
    const pins = Array.from({ length: n }, (_, i) => mapPin(i, n, width, height).map((v, k) => v * [width, height][k] / 100));
    pins.forEach(([x, y], i) => {
      assert.ok(x > 18 && x < width - 18 && y > 24 && y < height, `${n} rooms, label ${i}`);
      pins.slice(0, i).forEach(([a, b]) => assert.ok(Math.abs(x - a) >= 36 || Math.abs(y - b) >= 25, `${n} rooms at ${width}px`));
    });
  }
});

test("room names and counts are escaped and honest", () => {
  const html = wings({ room: "<b>007</b>", balance: "$1 & up", connected: true, closeIcon: "" });
  assert.match(html, /&lt;b&gt;007&lt;\/b&gt;/);
  assert.match(html, /\$1 &amp; up/);
  assert.match(html, /aria-label="Close phone"/);
  assert.match(ledBar(undefined, 111), /aria-label="0 of 111 rooms visited"/);
  assert.doesNotMatch(ledBar(0, 111), /class="on"/);
  assert.equal(ledBar(1, 111).match(/class="on"/g).length, 1);
  assert.equal(ledBar(500, 111).match(/class="on"/g).length, 20);
});

test("a projection and its controls share a single shell between the curved rails", () => {
  for (const narrow of [false, true]) {
    const html = phoneShell({
      tab: "Messages", lit: "Messages", narrow, room: "010", closeIcon: "",
      top: { kind: "comms" }, bodyHtml: '<div role="log"></div>',
    });
    assert.equal(html.match(/role="dialog"/g).length, 1);
    assert.equal(html.match(/aria-current="page"/g).length, 1);
    assert.match(html, /data-nav="Messages" aria-current="page"/);
    const rails = [...html.matchAll(/data-ring="(\w+)" data-sag="(\d+)"/g)];
    assert.deepEqual(rails.map(m => m[1]), narrow ? ["top", "tier", "base"] : ["top", "base"]);
    for (const [, , sag] of rails) assert.equal(Number(sag), narrow ? RING.narrowSag : RING.sag);
    const projection = html.indexOf('data-holo="comms"'), log = html.indexOf('role="log"');
    assert.ok(rails.at(-2).index < projection && projection < log && log < rails.at(-1).index);
  }
});
