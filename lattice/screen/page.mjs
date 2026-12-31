/** The same screen on a page: real text, which can be read aloud, selected and
 * made larger. It can sit on a Backroom's page or in a panel of the phone. */
import { createFeed } from "./feed.mjs";
import { ENDS, STAND_IN, blank, describe } from "./view.mjs";

/** The styles are in `page.css`. Nothing here writes HTML, so no output can be any. */
export function createScreenPanel({ address, room, document = globalThis.document, feed: make = createFeed, now = Date.now }) {
  const el = (tag, name, text) => { const made = document.createElement(tag); if (name) made.className = name; if (text !== undefined) made.textContent = text; return made; };
  const root = el("section", "room-screen");
  root.setAttribute("aria-label", `${room} computer screen`);
  // A local control may disappear as the feed changes; the named panel is
  // a programmatic fallback, not a new stop in the keyboard tab order.
  root.tabIndex = -1;
  const head = el("header"), title = el("h2", "", room), status = el("p", "room-screen-status"), badge = el("strong", "room-screen-stand-in", STAND_IN), lead = el("p", "room-screen-command"), about = el("p", "room-screen-about");
  const output = el("pre", "room-screen-output"), others = el("ul", "room-screen-others"), files = el("ul", "room-screen-files"), picture = el("img", "room-screen-picture"), again = el("button", "room-screen-again", "Keep watching");
  // A change of state is said aloud. Each line of output isn't, or nothing else could be heard.
  status.setAttribute("role", "status"); output.tabIndex = 0; output.setAttribute("aria-label", "Output"); files.setAttribute("aria-label", "Files"); others.setAttribute("aria-label", "Also running");
  picture.alt = "What the program shows"; again.type = "button"; again.addEventListener("click", () => feed.start());
  head.append(title, status, badge);
  root.append(head, lead, about, output, others, picture, files, again);

  let drawn = "";
  const feed = make({ address, onChange: () => draw() });
  const set = (node, text) => { if (node.textContent !== text) node.textContent = text; node.hidden = text === ""; };
  function draw() {
    const { view, end, live, skew, picture: given } = feed.now;
    const shown = live && !end ? given : null;
    const model = end ? blank(room, ENDS[end] ?? ENDS.gone) : describe(live || !view ? view : { ...view, seen: "unknown", commands: [], files: [], file_kinds: [], picture: null }, { room, now: now(), skew });
    const next = JSON.stringify([model, shown?.sha256, end]);
    if (next === drawn) return;
    drawn = next;
    const focused = root.contains?.(document.activeElement) ? document.activeElement : null;
    root.dataset.state = model.state;
    set(status, model.since ? `${model.status} · ${model.since}` : model.status);
    badge.hidden = !model.stand_in; again.hidden = end !== "time";
    set(lead, model.lead?.title ?? ""); set(about, model.lead ? [model.lead.status, model.lead.time].filter(Boolean).join(" · ") : "");
    const low = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    set(output, model.lead?.lines?.join("\n") ?? "");
    // Whoever scrolled up is reading.
    if (low) output.scrollTop = output.scrollHeight;
    list(others, model.others.map((one) => `${one.title} · ${one.status.toLowerCase()}`));
    list(files, [...model.files.map((one) => `${{ added: "New", changed: "Changed", removed: "Removed" }[one.change]}: ${one.name}${one.size ? `, ${one.size}` : ""}`), ...model.kinds]);
    picture.hidden = !shown; if (shown) { if (picture.src !== shown.url) picture.src = shown.url; } else picture.removeAttribute("src");
    // Capture focus before hiding controls: a browser may have blurred them.
    if (focused?.hidden && (document.activeElement === focused || document.activeElement === document.body)) {
      root.focus({ preventScroll: true });
    }
  }
  function list(node, lines) { node.replaceChildren(...lines.map((line) => el("li", "", line))); node.hidden = lines.length === 0; }
  let clock = null;
  draw();
  return {
    root,
    /** Puts it into a host, or takes it out with null. A host that rebuilds itself gives a new one each time, and the panel and where it was scrolled to stay. */
    mount(host, focus) {
      if (!host) { feed.stop(); clearInterval(clock); clock = null; root.remove?.(); return; }
      if (root.parentNode !== host) { const at = output.scrollTop; host.replaceChildren(root); output.scrollTop = at; }
      feed.start(); clock ??= setInterval(draw, 1000);
      if (focus && root.contains?.(focus)) (focus.hidden ? root : focus).focus({ preventScroll: true });
    },
    /** Call it before the host is rebuilt. It answers what had the focus. */
    beforeRender() { return root.contains?.(document.activeElement) ? document.activeElement : null; },
    close() { this.mount(null); feed.close(); },
  };
}
