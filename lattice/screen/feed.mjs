/** Listens to a room's screen. It has nothing to send with: an EventSource only
 * receives. It listens while somebody can see it, and lets go when nobody does. */

const AGAIN_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
/** The server says something at least every 20 seconds. */
const SILENT_MS = 50_000;

/** `address` is asked for before each connection, since a ticket for it may be good only once. */
export function createFeed({ address, onChange, EventSource = globalThis.EventSource, document = globalThis.document, againMs = AGAIN_MS, silentMs = SILENT_MS, random = Math.random }) {
  let source = null, wanted = false, tries = 0, timer = null, silence = null, turn = 0, closed = false;
  const now = { view: null, picture: null, end: null, live: false, skew: 0 };
  const say = () => { if (!closed) onChange(now); };
  const quiet = () => { clearTimeout(silence); silence = setTimeout(() => drop(true), silentMs); };

  function drop(again) {
    clearTimeout(timer); clearTimeout(silence);
    turn++;
    source?.close(); source = null;
    if (now.live) { now.live = false; say(); }
    if (again && wanted && !closed) timer = setTimeout(open, againMs[Math.min(tries++, againMs.length - 1)] * (0.75 + random() / 2));
  }
  async function open() {
    if (source || !wanted || closed || document?.hidden) return;
    const mine = ++turn;
    let url;
    try { url = await address(); } catch { if (mine === turn) drop(true); return; }
    if (mine !== turn || !wanted || closed || document?.hidden) return;
    let opened;
    try { opened = source = new EventSource(url); } catch { if (mine === turn) drop(true); return; }
    const on = (name, act) => opened.addEventListener(name, (event) => {
      if (opened !== source) return;
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      quiet(); act(data); say();
    });
    on("view", ({ view }) => {
      if (!view || typeof view !== "object") return;
      tries = 0;
      Object.assign(now, { view, end: null, live: true, skew: Date.parse(view.at) - Date.now() || 0 });
      if (now.picture && now.picture.sha256 !== view.picture?.sha256) now.picture = null;
    });
    on("picture", ({ sha256, media_type, untrusted_picture }) => {
      if (typeof sha256 !== "string" || sha256 !== now.view?.picture?.sha256 || typeof untrusted_picture !== "string") return;
      // Only these two, and only as a picture: nothing that a page could run.
      if (media_type === "image/png" || media_type === "image/jpeg") now.picture = { sha256, url: `data:${media_type};base64,${untrusted_picture.replace(/[^A-Za-z0-9+/=]/g, "")}` };
    });
    on("still", () => {});
    on("end", ({ reason }) => {
      wanted = false;
      drop(false);
      // What it held belongs to nobody any more.
      Object.assign(now, { view: null, picture: null, end: reason });
    });
    opened.addEventListener("error", () => { if (opened === source) drop(true); });
    quiet();
  }
  const seen = () => { if (document?.hidden) drop(false); else void open(); };
  document?.addEventListener?.("visibilitychange", seen);
  return {
    get now() { return now; },
    start() { if (closed || wanted) return; wanted = true; tries = 0; now.end = null; void open(); },
    stop() { wanted = false; drop(false); },
    close() { wanted = false; drop(false); closed = true; document?.removeEventListener?.("visibilitychange", seen); },
  };
}
