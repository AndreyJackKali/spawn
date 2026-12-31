/** What a room's screen says, made from one `spawn.room-screen.v1` view. The
 * room and the page both use it, so they always say the same. It knows nothing
 * of how it is drawn. */

export const SCREEN_SCHEMA = "spawn.room-screen.v1";

const STATES = {
  awake: "Awake, ready for the next task",
  asleep: "Asleep until an agent needs it",
  preparing: "Waking up",
  waiting: "Next in line for a server",
  off: "Turned off",
  stored: "Saved, back with the next task",
  none: "Starts with the first task",
  failed: "Its owner is needed",
  unknown: "Waiting for its server",
  removed: "This room has no computer",
};
/** Said where there is no view to show. */
export const ENDS = {
  off: "This room keeps its screen to itself",
  full: "Every seat is taken. One opens soon",
  time: "Still watching?",
  gone: "This screen has closed",
};

const LINE = 160;
/** The server took care of this already. A screen in a room still draws only what one line can hold. */
const plain = (value, most = LINE) => [...String(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu, "")].slice(0, most).join("");
const ms = (value) => { const at = Date.parse(value ?? ""); return Number.isFinite(at) ? at : null; };

export function span(from, to) {
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} s`;
  return `${Math.floor(seconds / 3600)} h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")} min`;
}
export function size(bytes) {
  if (!Number.isFinite(bytes) || !(bytes >= 1024)) return `${Math.max(0, Number.isFinite(bytes) ? Math.floor(bytes) : 0)} B`;
  let at = Math.min(3, Math.floor(Math.log2(bytes) / 10));
  let value = bytes / 1024 ** at;
  if (at < 3 && (value >= 10 ? Math.round(value) : Number(value.toFixed(1))) >= 1024) {
    at += 1;
    value = bytes / 1024 ** at;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${["B", "KB", "MB", "GB"][at]}`;
}

function ended(one) {
  if (one.state === "exited") return one.exit_code === null ? "Finished" : one.exit_code === 0 ? "Finished" : `Ended with code ${one.exit_code}`;
  return { stopped: "Stopped", timed_out: "Reached its time limit", interrupted: "Interrupted", unknown: "Waiting for word", accepted: "Starting" }[one.state] ?? "Running";
}

/** `room` is the name over the screen. `now` is the viewer's clock, moved to the server's by `skew`. */
export function describe(view, { room = "", now = Date.now(), skew = 0 } = {}) {
  if (!view || view.schema !== SCREEN_SCHEMA) return blank(room, "Connecting");
  const at = now + skew, running = view.commands.filter((one) => one.ended_at === null), main = running[0] ?? view.commands[0] ?? null;
  const busy = view.seen === "awake" && running.length > 0;
  const commands = view.commands.map((one) => {
    const from = ms(one.started_at), to = ms(one.ended_at) ?? at;
    return { title: plain(one.title), by: plain(one.by, 60), status: ended(one), running: one.ended_at === null, good: one.ended_at === null || (one.state === "exited" && !one.exit_code), time: from === null ? "" : span(from, to), lines: one.lines === null ? null : one.lines.map((line) => plain(line)) };
  });
  const lead = main ? commands[view.commands.indexOf(main)] : null, words = STATES[view.seen] ?? STATES.unknown;
  return {
    room: plain(room, 60),
    state: busy ? "working" : view.seen === "awake" ? "ready" : view.seen,
    status: busy ? (running.length > 1 ? `${running.length} commands running` : `${lead.by} is working`) : words,
    since: view.seen === "awake" ? "" : (() => { const from = ms(view.seen_at); return from === null ? "" : span(from, at); })(),
    lead, others: commands.filter((one) => one !== lead),
    files: view.files.map((one) => ({ name: plain(one.name, 80), change: one.change, size: one.change === "removed" ? "" : size(one.bytes) })),
    // A visitor gets how many files of which kind, in place of their names.
    kinds: (view.file_kinds ?? []).map((one) => `${plain(one.kind, 40)}: ${one.count | 0}`),
    picture: view.picture, stand_in: view.stand_in === true,
  };
}
export function blank(room, status, state = "quiet") {
  return { room: plain(room, 60), state, status, since: "", lead: null, others: [], files: [], kinds: [], picture: null, stand_in: false };
}
export const STAND_IN = "STAND-IN COMPUTER";
