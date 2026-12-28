import type { SeenState } from "./room-computer.ts";
import { SCREEN_LIMITS, SCREEN_SCHEMA, ownerView, quietView, type ScreenFrame, type ScreenNames, type ScreenPicture, type ScreenView } from "./room-computer-screen.ts";
import { VISITOR_LIMITS, VisitorScreen, visitorsMayLook, type VisitorSource, type VisitorView } from "./room-computer-screen-visitors.ts";

/** Everything about a room that a screen hangs on. It is read again for every
 * frame, so that what its owner changes counts at once. */
export interface ScreenSource {
  /** SPAWN's own record of the computer. Null when the room has none. */
  computer: { computer_id: string; generation: number; seen: SeenState; seen_at: string } | null;
  /** Whose room it is now, so that somebody who gave it away stops being shown it. */
  owner: string;
  /** What visitors may see. Null or absent: nothing. */
  visitors?: VisitorSource | null;
}
export interface ScreenPorts {
  /** Null when there is no such room any more. */
  source(room: string): Promise<ScreenSource | null>;
  /** Asks the computer's host. It waits for something new, and throws when the host doesn't answer. */
  look(computer: string, after: string | null, signal: AbortSignal): Promise<ScreenFrame>;
  picture(computer: string, sha256: string, signal: AbortSignal): Promise<{ type: ScreenPicture["type"]; untrusted_picture: string }>;
  names: ScreenNames;
  now(): number;
}
export type ScreenEnd = "off" | "full" | "time" | "gone";
export type ScreenEvent =
  | { type: "view"; view: ScreenView | VisitorView }
  /** `sha256` is the one that the view names. */
  | { type: "picture"; sha256: string; media_type: ScreenPicture["type"]; untrusted_picture: string }
  /** `off` also when it never was theirs: nobody is told which. */
  | { type: "end"; reason: ScreenEnd }
  | { type: "still" };
export interface RelayOptions { frameEveryMs?: number; quietMs?: number; lingerMs?: number; unsureMs?: number; againMs?: readonly number[]; viewersPerRoom?: number; viewersAll?: number; viewMs?: number; stillMs?: number; visitorDelayMs?: number; visitorsPerRoom?: number; visitorsAll?: number }

/** `owner` is null for a visitor. */
interface Watcher { owner: string | null; send: (event: ScreenEvent) => void; since: number; told: string | null; pictured: string | null; heard: number }
interface Room { room: string; watchers: Set<Watcher>; stop: AbortController; frame: ScreenFrame | null; view: ScreenView | null; visitors: VisitorScreen; visitor: VisitorView | null; picture: Extract<ScreenEvent, { type: "picture" }> | null; unsure_since: number | null; changed: boolean; empty_since: number | null; wake: () => void }

/** One look for a room, however many watch, and none when nobody does. The owner
 * gets the owner's view. A visitor gets what `VisitorScreen` makes, if anything.
 *
 * It only goes one way: a watcher has nothing to send with. And it never asks
 * for a computer to be awake. While SPAWN's own record says that one sleeps, its
 * host isn't even called. */
export class ScreenRelay {
  private ports: ScreenPorts;
  private options: Required<RelayOptions>;
  private rooms = new Map<string, Room>();

  constructor(ports: ScreenPorts, options: RelayOptions = {}) {
    this.ports = ports;
    this.options = {
      frameEveryMs: SCREEN_LIMITS.frameEveryMs, quietMs: 5_000, lingerMs: 5_000, unsureMs: SCREEN_LIMITS.unsureMs, againMs: [2_000, 5_000, 15_000, 30_000],
      viewersPerRoom: SCREEN_LIMITS.viewersPerRoom, viewersAll: SCREEN_LIMITS.viewersAll, viewMs: SCREEN_LIMITS.viewSeconds * 1000, stillMs: 20_000,
      visitorDelayMs: VISITOR_LIMITS.delayMs, visitorsPerRoom: VISITOR_LIMITS.perRoom, visitorsAll: VISITOR_LIMITS.all, ...options,
    };
  }
  get watching(): number { return this.rooms.size; }

  /** Whoever calls this has settled who asks. They are shown something only once
   * SPAWN's records say that the room is theirs. The answer stops it. */
  watch(room: string, owner: string, send: (event: ScreenEvent) => void): () => void { return this.add(room, owner, send); }
  /** For anybody else. They are shown something only while the room's owner wants that. */
  watchAsVisitor(room: string, send: (event: ScreenEvent) => void): () => void { return this.add(room, null, send); }
  private add(room: string, owner: string | null, send: (event: ScreenEvent) => void): () => void {
    let mine = this.rooms.get(room);
    const { options } = this, same = (one: Watcher) => (one.owner === null) === (owner === null), count = (one: Room | undefined) => [...(one?.watchers ?? [])].filter(same).length;
    const all = [...this.rooms.values()].reduce((sum, one) => sum + count(one), 0);
    // Visitors have seats of their own, so an owner always gets in.
    if (all >= (owner === null ? options.visitorsAll : options.viewersAll) || count(mine) >= (owner === null ? options.visitorsPerRoom : options.viewersPerRoom)) { send({ type: "end", reason: "full" }); return () => {}; }
    const now = this.ports.now(), watcher: Watcher = { owner, send, since: now, told: null, pictured: null, heard: now };
    if (!mine) {
      mine = { room, watchers: new Set(), stop: new AbortController(), frame: null, view: null, visitors: new VisitorScreen(room, options.visitorDelayMs), visitor: null, picture: null, unsure_since: null, changed: false, empty_since: null, wake: () => {} };
      this.rooms.set(room, mine);
      void this.run(mine);
    }
    const { watchers } = mine, here = mine;
    watchers.add(watcher);
    here.empty_since = null;
    // The next round tells them. It comes now, so that the room is read before anything is shown.
    here.wake();
    return () => { watchers.delete(watcher); };
  }
  /** Call it when the owner changed something about a room, so that nobody sees a second more. */
  changed(room: string): void { const mine = this.rooms.get(room); if (mine) { mine.changed = true; mine.wake(); } }
  close(): void { for (const one of this.rooms.values()) { this.finish(one, "gone"); one.stop.abort(); one.wake(); } }

  private finish(mine: Room, reason: ScreenEnd, who: (one: Watcher) => boolean = () => true): void {
    for (const one of mine.watchers) if (who(one)) { mine.watchers.delete(one); tell(one, { type: "end", reason }); }
  }

  private async run(mine: Room): Promise<void> {
    const { options, ports } = this, { signal } = mine.stop;
    let failed = 0, look: Promise<ScreenFrame | null> | null = null, hand = new AbortController(), looked = 0, next = 0;
    try {
      while (!signal.aborted) {
        const asked = ports.now();
        mine.changed = false;
        // Records that don't answer are as good as records that can't be read.
        const source = await Promise.race([ports.source(mine.room), late(options.unsureMs, signal)]).catch(() => undefined), now = ports.now();
        if (source === null) return this.finish(mine, "gone");
        // Something changed while they were read, so what they said may be over already.
        if (mine.changed) continue;
        if (source !== undefined) this.admit(mine, source, now);
        if (mine.watchers.size === 0) {
          mine.empty_since ??= now;
          if (now - mine.empty_since >= options.lingerMs) return;
        }
        if (source === undefined) {
          mine.unsure_since ??= asked;
          // Whose room it is now, nobody can say. What was shown goes dark, and comes back with the records.
          if (now - mine.unsure_since >= options.unsureMs) { this.forget(mine); this.finish(mine, "off", (one) => one.owner === null); }
        } else {
          mine.unsure_since = null;
          const { computer } = source;
          if (!computer) { this.forget(mine); this.finish(mine, "off"); }
          else if (computer.seen !== "awake" && computer.seen !== "preparing") {
            // What was asked before is about a time that is over. Its answer must not come after a newer one.
            hand.abort(); mine.frame = null; look = null; failed = 0;
            mine.view = quietView({ seen: computer.seen, seen_at: computer.seen_at, at: new Date(now).toISOString(), stand_in: false });
          } else if (!look && now >= next && mine.watchers.size > 0) {
            looked = now;
            const about = computer, after = mine.frame?.computer_id === about.computer_id ? mine.frame.mark : null;
            const asking = hand = new AbortController(), over = asking.signal;
            const mark = look = ports.look(about.computer_id, after, AbortSignal.any([signal, over])).then((frame) => {
              if (over.aborted) return null;
              if (frame.computer_id !== about.computer_id) throw new Error("another computer's screen");
              failed = 0; mine.frame = frame;
              return frame;
            }).catch(() => { if (!over.aborted) failed += 1; return null; });
            void look.then(async (frame) => {
              if (over.aborted) return;
              if (look === mark) look = null;
              next = Math.max(looked + options.frameEveryMs, frame ? 0 : ports.now() + options.againMs[Math.min(failed - 1, options.againMs.length - 1)]!);
              if (frame?.picture && mine.picture?.sha256 !== frame.picture.sha256 && [...mine.watchers].some((one) => one.owner !== null)) {
                const { sha256 } = frame.picture;
                mine.picture = await ports.picture(frame.computer_id, sha256, signal).then((got) => ({ ...got, media_type: got.type, type: "picture" as const, sha256 })).catch(() => mine.picture);
              }
              mine.wake();
            });
          }
          if (mine.frame && computer && (computer.seen === "awake" || computer.seen === "preparing")) {
            const { frame } = mine;
            // A frame of a machine that was replaced meanwhile isn't this computer's screen any more.
            if (frame.computer_id !== computer.computer_id || frame.generation < computer.generation) this.forget(mine);
            else if (failed > 1) mine.view = quietView({ seen: "unknown", seen_at: frame.at, at: new Date(now).toISOString(), stand_in: frame.stand_in });
            else mine.view = ownerView(frame, ports.names);
          } else if (computer && failed > 1) mine.view = quietView({ seen: "unknown", seen_at: computer.seen_at, at: new Date(now).toISOString(), stand_in: false });
        }
        const quiet = mine.view !== null && (mine.frame === null || mine.view.seen === "unknown" || mine.view.seen !== mine.frame.seen) ? mine.view : null;
        mine.visitor = source?.visitors && mine.view ? mine.visitors.view(source.owner, source.visitors, mine.frame, quiet, ports.names, now) : null;
        this.spread(mine, now, source !== undefined);
        const wait = Math.min(options.quietMs, options.stillMs, ...(!look && mine.watchers.size > 0 && (mine.frame !== null || failed > 0) ? [Math.max(1, next - ports.now())] : []), ...(mine.unsure_since === null || mine.view === null ? [] : [Math.max(1, mine.unsure_since + options.unsureMs - ports.now())]), ...(mine.visitors.due === null ? [] : [Math.max(1, mine.visitors.due - ports.now())]));
        if (!mine.changed) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, wait); mine.wake = () => { clearTimeout(timer); resolve(); }; if (signal.aborted) mine.wake(); });
      }
    } finally {
      mine.stop.abort();
      if (this.rooms.get(mine.room) === mine) this.rooms.delete(mine.room);
      this.finish(mine, "gone");
    }
  }

  /** Lets go of whoever may not look any more, before anything else is shown. */
  private admit(mine: Room, source: ScreenSource, now: number): void {
    const may = !!source.visitors && visitorsMayLook(mine.room, source.owner, source.visitors);
    if (!may) mine.visitors.forget();
    this.finish(mine, "off", (one) => (one.owner === null ? !may : one.owner !== source.owner));
    this.finish(mine, "time", (one) => now - one.since >= this.options.viewMs);
  }
  /** Lets go of everything that it holds of the computer. */
  private forget(mine: Room): void { mine.frame = null; mine.view = null; mine.picture = null; mine.visitor = null; mine.visitors.forget(); }
  /** `known` says that the records were read in this round, so that everybody here was admitted by them. */
  private spread(mine: Room, now: number, known: boolean): void {
    for (const one of mine.watchers) {
      // Whoever watched already is told once that it is dark. Whoever is new hears nothing yet.
      const own = one.owner !== null, view = known ? (own ? mine.view : mine.visitor) : own && mine.view === null && one.told !== null ? quietView({ seen: "unknown", seen_at: new Date(mine.unsure_since ?? now).toISOString(), at: new Date(now).toISOString(), stand_in: false }) : null;
      if (view) {
        const about = essence(view);
        if (about !== one.told) {
          one.told = about; one.heard = now; tell(one, { type: "view", view });
          // Whoever watches lets go of a picture that the view doesn't name, so the same one has to be sent again later.
          if (own && view.picture?.sha256 !== one.pictured) one.pictured = null;
        }
        if (known && own && view.picture && mine.picture?.sha256 === view.picture.sha256 && one.pictured !== view.picture.sha256) { one.pictured = view.picture.sha256; tell(one, mine.picture); }
      }
      if (now - one.heard >= this.options.stillMs) { one.heard = now; tell(one, { type: "still" }); }
    }
  }
}
const essence = (view: ScreenView | VisitorView) => JSON.stringify({ ...view, at: "" });
const late = (ms: number, signal: AbortSignal) => new Promise<undefined>((resolve) => { const timer = setTimeout(done, ms); function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(undefined); } signal.addEventListener("abort", done); });
/** Whoever has gone must not stop the others from being told. */
const tell = (one: Watcher, event: ScreenEvent) => { try { one.send(event); } catch { /* Its connection says so itself. */ } };

/** The events as `text/event-stream`, which a browser can only listen to. A
 * viewer that reads too slowly misses views, and gets the newest one next. */
export const screenStream = (relay: ScreenRelay, room: string, owner: string): ReadableStream<Uint8Array> => streamOf((send) => relay.watch(room, owner, send));
export const visitorStream = (relay: ScreenRelay, room: string): ReadableStream<Uint8Array> => streamOf((send) => relay.watchAsVisitor(room, send));
function streamOf(watch: (send: (event: ScreenEvent) => void) => () => void): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let stop = () => {}, held: ScreenEvent[] = [], over = false;
  const put = (controller: ReadableStreamDefaultController<Uint8Array>, event: ScreenEvent) => controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify({ schema: SCREEN_SCHEMA, ...event })}\n\n`));
  const flush = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    while (held.length > 0 && (controller.desiredSize ?? 0) > 0) put(controller, held.shift()!);
    if (over && held.length === 0) controller.close();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stop = watch((event) => {
        if (over) return;
        // The newest of each kind is enough.
        held = [...held.filter((one) => one.type !== event.type), event];
        if (event.type === "end") { over = true; held = [event]; }
        flush(controller);
      });
    },
    pull: flush,
    cancel() { over = true; held = []; stop(); },
  }, { highWaterMark: 2 });
}
export const SCREEN_HEADERS = Object.freeze({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-accel-buffering": "no" });
