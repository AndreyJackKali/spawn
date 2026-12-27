import test from "node:test";
import assert from "node:assert/strict";
import { createPortalTrigger } from "./spatial.mjs";

const point = (z, x = 0, y = 0) => ({ x, y, z });
test("approach hints, one prompt per crossing, departure and time both required to rearm", () => {
  const gate = createPortalTrigger();
  const stages = [85, 75, 25, 6, 2].map((z, t) => gate.sample(point(z), t * 1000).stage);
  assert.deepEqual(stages, ["idle", "warm", "prepare", "near", "near"]);
  assert.equal(gate.sample(point(0), 4200).crossed, true);
  gate.sample(point(8), 4500);
  assert.equal(gate.sample(point(-1), 4700).crossed, false);
  gate.sample(point(1), 8000);
  assert.equal(gate.sample(point(-1), 8100).crossed, false);
  gate.sample(point(7), 9000);
  assert.equal(gate.sample(point(-1), 9300).crossed, true);
});

test("fast motion tests the swept intersection, rejecting misses, glancing and reverse travel", () => {
  for (const [a, b, hit] of [
    [point(20, -4), point(-20, 4), true],
    [point(20, 4), point(-2, 2), false],
    [point(1, 1.4, 1.5), point(-1, 1.4, 1.5), false],
    [point(1, -4), point(-1, 4), false],
    [point(-2), point(2), false],
  ]) {
    const gate = createPortalTrigger();
    gate.sample(a, 0);
    assert.equal(gate.sample(b, 1000).crossed, hit);
  }
});

test("teleports, invalid geometry and clock reversal cannot trigger travel", () => {
  for (const options of [
    { coneDegrees: 90 },
    { near: 25 },
    { halfWidth: 0 },
    { cooldownMs: -1 },
    { prepare: NaN },
  ])
    assert.throws(() => createPortalTrigger(options), RangeError);
  const gate = createPortalTrigger();
  gate.sample(point(7), 50);
  assert.throws(() => gate.sample(point(1), 40), RangeError);
  assert.throws(() => gate.sample(point(Infinity), 80), RangeError);
  gate.reset();
  assert.equal(gate.sample(point(-1), 90).crossed, false);
});

test("a map clock restart or replay seek discards the old deadline but requires a new approach", () => {
  for (const restart of [0, 300_000]) {
    const gate = createPortalTrigger();
    gate.sample(point(10), 3_600_000);
    assert.equal(gate.sample(point(-1), 3_600_500).crossed, true);
    gate.reset();
    assert.equal(gate.sample(point(1), restart).crossed, false);
    assert.equal(gate.sample(point(-1), restart + 100).crossed, false);
    gate.sample(point(10), restart + 500);
    assert.equal(gate.sample(point(-1), restart + 1000).crossed, true);
  }
});

test("teleporting during cooldown on the same clock cannot bypass it", () => {
  const gate = createPortalTrigger();
  gate.sample(point(10), 0);
  assert.equal(gate.sample(point(-1), 100).crossed, true);
  gate.reset();
  gate.sample(point(10), 150);
  assert.equal(gate.sample(point(-1), 300).crossed, false);
  gate.sample(point(10), 3100);
  assert.equal(gate.sample(point(-1), 3300).crossed, true);
});
