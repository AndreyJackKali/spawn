import { COMPUTER_LIMITS, COMPUTER_SIZES, ComputerRefusal, type ComputerSize, type SeenState, type WantedState } from "./room-computer.ts";
import type { ComputerAct, DueOperation, RoomComputerStore } from "./room-computer-store.ts";

/** Decides which computers go to sleep, wake, get a server or are stored.
 *
 * `plan` is a function of what it is given: it reads no clock, keeps nothing and
 * changes nothing, so the same moment always gives the same plan and a test can
 * play a month. `schedule` reads the records, makes a plan, writes down what
 * came of it and says what to send. Call it every few seconds, and as soon as
 * something changed. A plan that was only half carried out does no harm. */

const GIB = 1024 ** 3;
/** Starting values. None of them was measured. */
export const SCHEDULE = Object.freeze({
  /** Memory of a server that is never given to computers: its own programs, and what virtax needs for each machine. */
  memoryKeptPart: 0.1,
  memoryKeptBytes: 2 * GIB,
  /** Of the pool, counting what the awake computers will need there when they go to sleep. */
  poolStoreAt: 0.7,
  poolFullAt: 0.85,
  /** Of the pool as it is. */
  poolAlertAt: 0.95,
  /** What a new machine may write to the pool soon after it was made. */
  makeBytes: 2 * GIB,
  /** How many are on their way to be stored for space on one server at the same time. Only when they are gone does anybody see what that gave. */
  storeAtOnce: 5,
  /** When others wait, an idle computer goes to sleep after this instead of `idleSeconds`. */
  shortIdleSeconds: 60,
  /** After this wait, a computer that is in use and had its turn has to give way. */
  patienceSeconds: 300,
  turnSeconds: 1800,
});
export type Schedule = typeof SCHEDULE;

export interface ComputerLoad {
  computer_id: string;
  owner: string;
  size: ComputerSize;
  server: string | null;
  wanted: WantedState;
  seen: SeenState;
  /** Whether its room is on. */
  powered: boolean;
  /** It is awake, on its way there, or may be, as far as anybody knows. */
  holds_memory: boolean;
  /** Since when somebody waits for it to be awake. Null when nobody does, or it was let in already. */
  waits_ms: number | null;
  /** Since when it is in the state that it is in. */
  seen_ms: number;
  last_used_ms: number | null;
  commands_running: number;
  /** An agent asked for this, up to the limit. */
  stay_awake_until_ms: number | null;
  /** Files changed that no saved copy has. */
  unsaved: boolean;
  /** When the last saved copy was taken. */
  saved_ms: number | null;
  /** A copy is being taken that nothing waits for. */
  saving: boolean;
  /** When the last try to take a copy ended. */
  tried_ms: number | null;
  /** Something is on its way to it. */
  busy: boolean;
  /** An earlier plan told it to give way. It stays the one until nobody needs its place. */
  giving_way: boolean;
}
export interface ServerLoad {
  server: string;
  /** Whether its host answers and knows its virtax, and whether new computers may go there. */
  answers: boolean;
  open: boolean;
  /** It is about to be upgraded or taken away. What is there finishes, is saved and stored, and nothing new goes there. */
  emptying?: boolean;
  memory_bytes: number;
  memory_free_bytes: number;
  pool_bytes: number;
  pool_used_bytes: number;
}
export interface Plan {
  /** May go on their way now, on the server they have. */
  wake: string[];
  /** Get this server, and may go on their way. */
  place: { computer_id: string; server: string }[];
  /** They wait, and this is why. */
  wait: { computer_id: string; why: "no_space" | "own_limit" }[];
  sleep: { computer_id: string; why: "idle" | "space" | "gave_way" | "own_limit" | "emptying" }[];
  /** They finish the commands that run, take no new ones, and then go to sleep, because others waited long enough. */
  give_way: string[];
  store: { computer_id: string; why: "unused" | "space" | "emptying" }[];
  /** Awake for long with changes that no saved copy has. They stay awake and in use. Few at a time on each server. */
  save: string[];
  /** For a person. */
  alerts: { server: string; why: "pool" | "silent" }[];
}

export const memoryOf = (size: ComputerSize): number => COMPUTER_SIZES[size].memory;
/** What computers may use of a server's memory together. */
export const memoryFor = (server: ServerLoad, rules: Schedule = SCHEDULE): number =>
  Math.max(0, server.memory_bytes - Math.max(rules.memoryKeptBytes, server.memory_bytes * rules.memoryKeptPart));
const usedAt = (one: ComputerLoad) => Math.max(one.last_used_ms ?? 0, one.seen_ms);
/** A command runs, or the last use is less than ten minutes ago, or an agent asked for it. */
export const isInUse = (one: ComputerLoad, now: number): boolean =>
  one.commands_running > 0 || now - usedAt(one) < COMPUTER_LIMITS.idleSeconds * 1000 || (one.stay_awake_until_ms !== null && now < one.stay_awake_until_ms);
/** Computers of one owner that are awake or on their way. */
export const awakeOf = (owner: string, computers: Iterable<ComputerLoad>): number => {
  let count = 0;
  for (const one of computers) if (one.owner === owner && one.holds_memory && one.wanted === "awake") count++;
  return count;
};

interface Room { server: ServerLoad; memory: number; pool: number; /** What is on its way out already. */ leaving: number; /** What was told to give way. */ promised: number; /** Somebody before you waits for this one. */ taken: boolean }

export function plan(now: number, computers: readonly ComputerLoad[], servers: readonly ServerLoad[], given: { rules?: Schedule; awakePerOwner?: (owner: string) => number } = {}): Plan {
  const rules = given.rules ?? SCHEDULE, limit = given.awakePerOwner ?? (() => COMPUTER_LIMITS.awakePerOwner);
  const out: Plan = { wake: [], place: [], wait: [], sleep: [], give_way: [], store: [], save: [], alerts: [] };
  const sleeping = new Set<string>(), rooms = new Map<string, Room>(), awake = new Map<string, number>(), here = new Map<string, ComputerLoad[]>();

  /* what every server has */
  for (const server of servers) rooms.set(server.server, { server, memory: memoryFor(server, rules), pool: server.pool_used_bytes, leaving: 0, promised: 0, taken: false });
  const known = new Map<string, number>();
  for (const one of computers) {
    if (one.server !== null) { const all = here.get(one.server); if (all) all.push(one); else here.set(one.server, [one]); }
    if (!one.holds_memory) continue;
    if (one.wanted === "awake") awake.set(one.owner, (awake.get(one.owner) ?? 0) + 1);
    const room = one.server === null ? undefined : rooms.get(one.server);
    if (!room) continue;
    const bytes = memoryOf(one.size);
    room.memory -= bytes;
    // Its memory goes to the pool when it sleeps, and there has to be room for that whenever it comes.
    room.pool += bytes;
    if (one.wanted !== "awake") room.leaving += bytes; else if (one.giving_way) room.promised += bytes;
    // A machine that is only on its way isn't in what the server says of its free memory.
    if (one.seen !== "awake") known.set(one.server!, (known.get(one.server!) ?? 0) + bytes);
  }
  for (const [name, room] of rooms) {
    const free = room.server.memory_free_bytes - Math.max(rules.memoryKeptBytes, room.server.memory_bytes * rules.memoryKeptPart) - (known.get(name) ?? 0);
    // Whatever else uses memory there counts as well.
    room.memory = Math.min(room.memory, free);
    if (!room.server.answers) out.alerts.push({ server: name, why: "silent" });
    else if (room.server.pool_used_bytes >= rules.poolAlertAt * room.server.pool_bytes) out.alerts.push({ server: name, why: "pool" });
  }
  const soon = (room: Room) => room.memory + room.leaving + room.promised;
  const poolIsFull = (room: Room, more: number) => room.pool + more > rules.poolFullAt * room.server.pool_bytes;
  const putToSleep = (one: ComputerLoad, why: Plan["sleep"][number]["why"]) => {
    out.sleep.push({ computer_id: one.computer_id, why });
    sleeping.add(one.computer_id);
    awake.set(one.owner, (awake.get(one.owner) ?? 1) - 1);
    const room = rooms.get(one.server ?? "");
    if (room) room.leaving += memoryOf(one.size);
  };
  const mayRest = (one: ComputerLoad) => one.seen === "awake" && one.wanted === "awake" && one.commands_running === 0 && !sleeping.has(one.computer_id);

  /* idle */
  for (const one of computers) if (mayRest(one) && !isInUse(one, now)) putToSleep(one, "idle");

  /* a server that is to be empty */
  const giveWay = new Set<string>(), leaves = (one: ComputerLoad) => rooms.get(one.server ?? "")?.server.emptying === true;
  for (const one of computers) {
    if (!leaves(one) || one.seen !== "awake" || one.wanted !== "awake" || sleeping.has(one.computer_id)) continue;
    if (one.commands_running === 0) putToSleep(one, "emptying"); else giveWay.add(one.computer_id);
  }

  /* those who wait: whoever has the fewest awake first, and then whoever waited longest */
  const waiting = computers.filter((one) => one.waits_ms !== null && one.powered && one.wanted === "awake" && !one.holds_memory
    // It is stored, and goes elsewhere when it is asked for again. Only one with changes that no copy has runs there once more, because that is how they are read.
    && !(leaves(one) && !one.unsaved));
  const idleLongest = (some: readonly ComputerLoad[], owner: string | null) => some
    .filter((one) => mayRest(one) && (owner === null || one.owner === owner) && now - usedAt(one) >= rules.shortIdleSeconds * 1000 && !(one.stay_awake_until_ms !== null && now < one.stay_awake_until_ms))
    .sort((a, b) => usedAt(a) - usedAt(b) || (a.computer_id < b.computer_id ? -1 : 1));
  while (waiting.length > 0) {
    let first = 0;
    for (let index = 1; index < waiting.length; index++) {
      const a = waiting[index]!, b = waiting[first]!, by = (awake.get(a.owner) ?? 0) - (awake.get(b.owner) ?? 0) || a.waits_ms! - b.waits_ms! || (a.computer_id < b.computer_id ? -1 : 1);
      if (by < 0) first = index;
    }
    const one = waiting.splice(first, 1)[0]!, bytes = memoryOf(one.size);
    if ((awake.get(one.owner) ?? 0) >= limit(one.owner)) {
      // Their own idle one makes place. Until it sleeps, this one waits.
      const [own] = idleLongest(computers, one.owner);
      if (own) putToSleep(own, "own_limit");
      out.wait.push({ computer_id: one.computer_id, why: "own_limit" });
      continue;
    }
    const more = bytes + (one.server === null ? rules.makeBytes : 0);
    const could = one.server !== null ? [rooms.get(one.server)].filter((room) => room !== undefined && room.server.answers) as Room[]
      : [...rooms.values()].filter((room) => room.server.answers && room.server.open && !room.server.emptying);
    const fits = could.filter((room) => !room.taken && room.memory >= bytes && !poolIsFull(room, more)).sort((a, b) => b.memory - a.memory || (a.server.server < b.server.server ? -1 : 1))[0];
    if (fits) {
      fits.memory -= bytes; fits.pool += more;
      awake.set(one.owner, (awake.get(one.owner) ?? 0) + 1);
      if (one.server === null) out.place.push({ computer_id: one.computer_id, server: fits.server.server }); else out.wake.push(one.computer_id);
      continue;
    }
    out.wait.push({ computer_id: one.computer_id, why: "no_space" });
    // One server is kept for it, so that a large one isn't passed by small ones for ever. A full pool isn't helped by sleep.
    const keep = could.filter((room) => !room.taken && !poolIsFull(room, more)).sort((a, b) => soon(b) - soon(a) || (a.server.server < b.server.server ? -1 : 1))[0];
    if (!keep) continue;
    keep.taken = true;
    const there = here.get(keep.server.server) ?? [];
    let short = bytes - Math.max(0, keep.memory) - keep.leaving;
    for (const idle of idleLongest(there, null)) { if (short <= 0) break; putToSleep(idle, "space"); short -= memoryOf(idle.size); }
    if (short <= 0 || now - one.waits_ms! < rules.patienceSeconds * 1000) continue;
    // Everybody there is busy. Whoever has more awake than this owner, and had its turn, finishes what runs and goes to sleep.
    const mine = awake.get(one.owner) ?? 0;
    const busy = there.filter((other) => other.seen === "awake" && other.wanted === "awake" && !sleeping.has(other.computer_id) && (awake.get(other.owner) ?? 0) > mine && (other.giving_way || now - other.seen_ms >= rules.turnSeconds * 1000))
      .sort((a, b) => Number(b.giving_way) - Number(a.giving_way) || (awake.get(b.owner) ?? 0) - (awake.get(a.owner) ?? 0) || a.seen_ms - b.seen_ms || (a.computer_id < b.computer_id ? -1 : 1));
    for (const other of busy) {
      if (short <= 0) break;
      short -= memoryOf(other.size);
      if (other.commands_running === 0) putToSleep(other, "gave_way"); else giveWay.add(other.computer_id);
    }
  }
  // Whoever was told to give way isn't let off because somebody else made place in between, as long as one waits who could use it.
  const left = new Set(out.wait.filter((one) => one.why === "no_space").map((one) => one.computer_id)), waited = left.size === 0 ? [] : computers.filter((one) => left.has(one.computer_id));
  for (const one of computers) {
    if (!one.giving_way || giveWay.has(one.computer_id) || sleeping.has(one.computer_id) || one.seen !== "awake" || one.wanted !== "awake") continue;
    if (!waited.some((other) => (other.server === null || other.server === one.server) && (awake.get(other.owner) ?? 0) < (awake.get(one.owner) ?? 0))) continue;
    if (one.commands_running === 0) putToSleep(one, "gave_way"); else giveWay.add(one.computer_id);
  }
  out.give_way = [...giveWay];

  /* so that a lost server costs no more than this */
  for (const [name, all] of here) {
    if (!rooms.get(name)?.server.answers) continue;
    // A host takes few at a time. Whoever was asked for last comes last, so that those that fail keep nobody else from a copy.
    const lastAsked = (one: ComputerLoad) => Math.max(one.saved_ms ?? 0, one.seen_ms, one.tried_ms ?? 0);
    const old = all.filter((one) => one.seen === "awake" && one.wanted === "awake" && !one.busy && one.unsaved && !sleeping.has(one.computer_id)
      && now - Math.max(one.saved_ms ?? 0, one.seen_ms) >= COMPUTER_LIMITS.saveEverySeconds * 1000 && now - (one.tried_ms ?? 0) >= SAVE_AGAIN_MS);
    old.sort((a, b) => lastAsked(a) - lastAsked(b) || (a.computer_id < b.computer_id ? -1 : 1));
    out.save.push(...old.slice(0, Math.max(0, COMPUTER_LIMITS.savesAtOnce - all.filter((one) => one.saving).length)).map((one) => one.computer_id));
  }

  /* what nobody used for long, and what takes space */
  const storable = (one: ComputerLoad) => one.server !== null && (one.seen === "asleep" || one.seen === "off") && !one.holds_memory && one.waits_ms === null && !one.unsaved && one.wanted !== "stored" && one.wanted !== "removed";
  const movable = (one: ComputerLoad) => storable({ ...one, waits_ms: null, seen: one.seen === "waiting" ? "asleep" : one.seen });
  for (const [name, all] of here) {
    const room = rooms.get(name);
    if (!room?.server.answers) continue;
    if (room.server.emptying) {
      const under = all.filter((one) => one.wanted === "stored" && one.seen !== "stored").length;
      for (const one of all.filter(movable).slice(0, Math.max(0, rules.storeAtOnce - under))) out.store.push({ computer_id: one.computer_id, why: "emptying" });
      continue;
    }
    const old = all.filter(storable).sort((a, b) => usedAt(a) - usedAt(b) || (a.computer_id < b.computer_id ? -1 : 1));
    let count = all.filter((one) => one.wanted === "stored" && one.seen !== "stored").length;
    for (const one of old) {
      if (now - usedAt(one) >= COMPUTER_LIMITS.storeAfterSeconds * 1000) { out.store.push({ computer_id: one.computer_id, why: "unused" }); count++; }
      else if (room.pool >= rules.poolStoreAt * room.server.pool_bytes && count < rules.storeAtOnce) { out.store.push({ computer_id: one.computer_id, why: "space" }); count++; } else break;
    }
  }
  return out;
}

/** One that couldn't be taken isn't asked for again before this. */
const SAVE_AGAIN_MS = 10 * 60_000;
const DAY_MS = 86_400_000, WEEK_MS = 7 * DAY_MS;
/** Weeks begin on Monday. The first day that a computer counts was a Thursday. */
const weekOf = (ms: number) => Math.floor((ms + 3 * DAY_MS) / WEEK_MS);
/** Which saved copies of one computer nobody needs any more: all but the last three, and the first of each
 * calendar week for four weeks. The first one stays the first however often this is asked, so it does get old. `named` are those that the records still point at (`RoomComputerStore.copiesInUse`). A copy of
 * the last day always stays, because the records may not have heard of it yet. */
export function copiesToDrop(copies: readonly { id: string; taken_ms: number }[], named: ReadonlySet<string>, now: number): string[] {
  const sorted = [...copies].sort((a, b) => b.taken_ms - a.taken_ms || (a.id < b.id ? -1 : 1)), keep = new Set(sorted.slice(0, 3).map((copy) => copy.id));
  const firsts = new Map(sorted.map((copy) => [weekOf(copy.taken_ms), copy]));
  for (const { id, taken_ms } of firsts.values()) if (now - taken_ms <= 4 * WEEK_MS) keep.add(id);
  return sorted.filter((copy) => !keep.has(copy.id) && !named.has(copy.id) && now - copy.taken_ms > DAY_MS).map((copy) => copy.id);
}

/** One round: a plan from the records as they are, written down in them, and the operations to send.
 * Without it (`RoomComputerStore.take` alone) nothing would keep a server from being overfilled. */
export function schedule(store: RoomComputerStore, now: number, servers: readonly ServerLoad[], given: {
  /** Who owns a room. The records don't know that. */
  ownerOf: (room: string) => string; rules?: Schedule; awakePerOwner?: (owner: string) => number; most?: number;
}): { plan: Plan; due: DueOperation[] } {
  const loads = store.loads(), rooms = new Map(loads.map((one) => [one.computer_id, one.room_id]));
  const made = plan(now, loads.map((one) => ({ ...one, owner: given.ownerOf(one.room_id) })), servers, given);
  // What can't be done as things are is left out. The next round sees why.
  const attempt = (act: () => unknown) => { try { act(); } catch (error) { if (!(error instanceof ComputerRefusal)) throw error; } };
  const ask = (id: string, wish: ComputerAct) => attempt(() => store.ask(rooms.get(id)!, `schedule:${wish.act}:${now}`, wish, store.get(rooms.get(id)!)!.lease_generation));
  store.giveWay(new Set(made.give_way));
  for (const { computer_id: id, why } of made.sleep) ask(id, { act: "rest", for_others: why !== "idle" });
  for (const { computer_id: id } of made.store) ask(id, { act: "store" });
  for (const id of made.save) ask(id, { act: "save" });
  for (const { computer_id: id, server } of made.place) attempt(() => store.place(rooms.get(id)!, server));
  for (const { computer_id: id } of made.wait) attempt(() => store.wait(rooms.get(id)!));
  const letIn = new Set(made.wake);
  return { plan: made, due: store.take(given.most, (computer) => letIn.has(computer)) };
}
