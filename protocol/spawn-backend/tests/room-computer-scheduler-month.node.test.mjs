import assert from "node:assert/strict";
import test from "node:test";
import { memoryOf, plan } from "../src/core/room-computer-scheduler.ts";

const GIB = 1024 ** 3, SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR, NOW = Date.parse("2027-01-04T18:00:00.000Z");
const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));

/** The same numbers for the same seed, everywhere. */
function dice(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}

/** Rooms, owners and two servers, minute by minute. Everything takes a while, some
 * of it fails, and servers go silent. What a computer writes to the pool only comes
 * back when it is stored. */
function month({ rooms, owners, days, seed, hogs = 6 }) {
  const roll = dice(seed), between = (low, high) => low + roll() * (high - low), servers = many(2, (index) => ({ name: `srv_${index}`, memory: 64 * GIB, pool: 900 * GIB, silent_until: 0, says: null }));
  const all = many(rooms, (index) => ({
    id: `cmp_${String(index).padStart(20, "0")}`, owner: index < hogs * 2 ? `hog_${index >> 1}` : `owner_${Math.floor(roll() ** 2 * owners)}`, size: roll() < 0.1 ? "large" : "small", server: null, wanted: "asleep", seen: "none", seen_ms: 0,
    used: null, runs: [], unsaved: false, asks_at: index < hogs * 2 ? NOW : NOW + between(0, 12) * DAY, left: 0, disk: 0, busy_until: 0, then: null, waits: null, keen: roll() ** 3, hog: index < hogs * 2,
  }));
  const seen = { interrupted: 0, over_memory: 0, most_pool: 0, waits: [], turn: 0, commands: 0, slept: 0, stored: 0, made: 0, silent: 0, starved: null, give_way: 0, awake: 0, refused: 0 }, active = new Set(), firsts = new Map();
  let giving = new Set(), calendar = [...all].sort((a, b) => b.asks_at - a.asks_at);
  const later = [];
  const holds = (one) => one.seen === "awake" || one.seen === "preparing";
  const go = (now, one, ms, then) => { one.busy_until = now + ms; one.then = then; };
  for (let now = NOW; now < NOW + days * DAY; now += MINUTE) {
    const hour = ((now / HOUR) % 24 + 24) % 24, day = hour > 14 || hour < 4 ? 1 : 0.25;
    for (const one of servers) if (roll() < 0.00005) { one.silent_until = now + between(3, 40) * MINUTE; seen.silent++; }
    /* what was under way comes to its end */
    for (const one of active) {
      if (one.then && one.busy_until <= now) { const then = one.then; one.then = null; then(now); }
      if (one.seen === "awake") { one.runs = one.runs.filter((ends) => { if (ends > now) return true; one.used = now; return false; }); }
    }
    /* people and agents */
    while (calendar.length > 0 && calendar.at(-1).asks_at <= now) { const one = calendar.pop(); if (roll() > day && !one.hog) { one.asks_at = now + between(1, 8) * HOUR; later.push(one); continue; } one.left = one.hog ? Infinity : 1 + Math.floor(roll() ** 3 * 25); active.add(one); }
    if (later.length > 0) { calendar.push(...later.splice(0)); calendar.sort((a, b) => b.asks_at - a.asks_at); }
    for (const one of active) {
      if (one.left <= 0 || one.runs.length > 0) continue;
      if (one.seen !== "awake" || one.wanted !== "awake") {
        if (one.wanted !== "awake" && !one.then) { one.wanted = "awake"; one.waits = now; }
        continue;
      }
      if (giving.has(one.id)) { seen.refused++; continue; }
      // A hog never leaves a moment between two commands. The others think in between.
      if (!one.hog && now - one.used < one.pause) continue;
      const long = roll() < 0.02 ? between(0.5, 2) * HOUR : between(0.1, 10) * MINUTE;
      one.runs.push(now + (one.hog ? 2 * HOUR : long)); one.used = now; one.pause = between(0, 6) * MINUTE; one.unsaved = true; one.left--; seen.commands++;
      one.disk = Math.min(5.5 * GIB, one.disk + roll() ** 4 * GIB);
      if (one.left <= 0) { one.asks_at = now + long + (0.3 + (1 - one.keen) * 14) * DAY * between(0.3, 1.7); calendar.push(one); }
    }
    calendar.sort((a, b) => b.asks_at - a.asks_at);
    /* the servers, as they are and as they say */
    for (const server of servers) {
      const there = [...active].filter((one) => one.server === server.name);
      const memory = there.filter(holds).reduce((sum, one) => sum + memoryOf(one.size), 0), pool = 60 * GIB + there.reduce((sum, one) => sum + one.disk + (one.seen === "asleep" ? one.memory : 0), 0);
      if (memory > server.memory - 2 * GIB) seen.over_memory++;
      seen.most_pool = Math.max(seen.most_pool, pool / server.pool); seen.awake = Math.max(seen.awake, there.filter(holds).length);
      if (server.silent_until <= now) server.says = { memory_free_bytes: Math.max(0, server.memory - GIB - memory), pool_used_bytes: Math.min(server.pool, Math.round(pool)) };
    }
    /* the plan, and what becomes of it */
    const answers = (name) => servers.find((one) => one.name === name).silent_until <= now;
    const loads = [...active].map((one) => ({ computer_id: one.id, owner: one.owner, size: one.size, server: one.server, wanted: one.wanted, seen: one.seen, powered: true, holds_memory: holds(one), waits_ms: holds(one) || one.wanted !== "awake" ? null : one.waits, seen_ms: one.seen_ms, last_used_ms: one.used, commands_running: one.runs.length, stay_awake_until_ms: null, unsaved: false, giving_way: giving.has(one.id) }));
    const found = plan(now, loads, servers.map((one) => ({ server: one.name, answers: one.silent_until <= now, open: true, memory_bytes: one.memory, pool_bytes: one.pool, ...one.says })));
    giving = new Set(found.give_way); seen.give_way += found.give_way.length;
    const byId = (id) => all[Number(id.slice(4))];
    const wakes = (one) => {
      const before = one.seen, fails = roll() < 0.01;
      Object.assign(one, { seen: "preparing", seen_ms: now });
      go(now, one, (before === "asleep" ? between(1, 20) : between(20, 120)) * SECOND, (at) => {
        if (fails) return Object.assign(one, before === "none" || before === "stored" ? { seen: before, server: null, disk: 0 } : { seen: before });
        one.seen = "awake"; one.seen_ms = at; one.used = Math.max(one.used ?? 0, at); one.pause = 0;
        const waited = at - one.waits; seen.waits.push(waited); one.waits = null;
        if (before === "none" || before === "stored") { seen.made++; one.disk = Math.max(one.disk, 0.5 * GIB); }
      });
    };
    for (const id of found.wake) { const one = byId(id); if (answers(one.server) && !one.then) wakes(one); }
    for (const { computer_id, server: name } of found.place) { const one = byId(computer_id); assert.equal(one.server, null); one.server = name; one.disk = Math.max(one.disk, 0.5 * GIB); wakes(one); }
    for (const { computer_id } of found.sleep) {
      const one = byId(computer_id);
      assert.equal(one.runs.length, 0, "a command was interrupted");
      if (one.then || !answers(one.server)) continue;
      one.wanted = "asleep";
      const stays = roll() < 0.02;
      go(now, one, between(5, 90) * SECOND, (at) => { if (stays) { one.wanted = "awake"; one.used = at; return; } one.seen = "asleep"; one.seen_ms = at; one.memory = memoryOf(one.size) * between(0.3, 1); one.unsaved = false; seen.slept++; });
    }
    for (const { computer_id } of found.store) {
      const one = byId(computer_id);
      if (one.then || one.wanted === "awake" || !answers(one.server)) continue;
      go(now, one, between(5, 60) * SECOND, (at) => { if (one.wanted === "awake") return; Object.assign(one, { seen: "stored", seen_ms: at, server: null, wanted: "stored" }); seen.stored++; if (one.left <= 0) active.delete(one); });
    }
    /* whoever has nothing awake waits for a turn */
    const has = new Set([...active].filter(holds).map((one) => one.owner)), hopeful = new Set();
    for (const one of active) if (one.waits !== null && !holds(one) && one.wanted === "awake" && !has.has(one.owner)) hopeful.add(one.owner);
    for (const owner of hopeful) { if (!firsts.has(owner)) firsts.set(owner, now); if (now - firsts.get(owner) > seen.turn) { seen.turn = now - firsts.get(owner); seen.starved = owner; } }
    for (const owner of [...firsts.keys()]) if (!hopeful.has(owner)) firsts.delete(owner);
  }
  seen.waits.sort((a, b) => a - b);
  return { ...seen, waits: undefined, half: seen.waits[seen.waits.length >> 1], most: seen.waits.at(-1), nearly: seen.waits[Math.floor(seen.waits.length * 0.99)], wakes: seen.waits.length };
}

test("a month with 5,000 rooms on two small servers overfills nothing, starves nobody and interrupts no command", (t) => {
  const seen = month({ rooms: 5000, owners: 1800, days: 30, seed: 1 });
  t.diagnostic(JSON.stringify(seen));
  assert.equal(seen.over_memory, 0);
  assert.ok(seen.most_pool < 0.95, `the pool was ${Math.round(seen.most_pool * 100)}% full`);
  // Somebody's two-hour command, and the turn before it.
  assert.ok(seen.turn < 6 * HOUR, `${seen.starved} had nothing for ${Math.round(seen.turn / MINUTE)} minutes`);
  // It was a month in which there was something to decide.
  assert.ok(seen.commands > 20_000 && seen.slept > 5_000 && seen.stored > 500 && seen.give_way > 0 && seen.silent > 0 && seen.awake >= 25, "nothing much happened");
});
