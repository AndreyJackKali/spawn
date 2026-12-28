// The ORBIT hologram's own furniture: the curved ring of eight tabs, the two
// plates beside it, the curved console, and the places the 3D pieces fill.
// orbit_hologram_scenes.js draws the metal under these same boxes, so the keys
// and their light are placed by one set of sums. No DOM or WebGL in here.

/** Half the angle of the cylinder wall that faces the viewer. */
export const RING = { half: 62 * Math.PI / 180, sag: 26, narrowSag: 12 };

/** The top ring. AL1C3 stays off it: she is a room, not a section. */
export const TABS = [
  ["Home", "HOME"], ["Workspace", "WORKSPACE"], ["Backrooms", "BACKROOMS"], ["Map", "MAP"],
  ["Ask", "ASK"], ["Studio", "STUDIO"], ["Vault", "VAULT"], ["Fund", "BALANCE"],
];
/** The console holds the four sections the ring has no tab for. */
export const CONSOLE = [["Agent", "AGENT"], ["Messages", "MESSAGES"], ["Club", "CLUB"], ["Guide", "CONTROLS"]];

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// A key's box on the wall, in shares of the ring's width and of its sag.
export function keyPlace(i, n) {
  const { half } = RING, wide = Math.sin(half), low = Math.cos(half);
  const from = -half + 2 * half * i / n, to = from + 2 * half / n, mid = (from + to) / 2;
  const at = a => 50 + 50 * Math.sin(a) / wide;
  return {
    left: at(from), width: at(to) - at(from), drop: (Math.cos(mid) - low) / (1 - low),
    // Sag to width is the same on both layouts, so one slope serves both.
    tilt: -Math.atan(.032 * 2 * wide * Math.tan(mid) / (1 - low)) * 180 / Math.PI,
  };
}

function ring(name, label, keys, active, sag) {
  return `<nav class="oh-ring oh-ring-${name}" data-ring="${name}" data-sag="${sag}" style="--sag:${sag}px" aria-label="${label}">${keys.map(([id, text], i) => {
    const { left, width, drop, tilt } = keyPlace(i, keys.length);
    return `<button type="button" class="oh-key" data-nav="${id}"${active === id ? ' aria-current="page"' : ""} style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%;top:${(drop * sag).toFixed(2)}px;transform:skewY(${tilt.toFixed(2)}deg)"><span>${text}</span></button>`;
  }).join("")}</nav>`;
}

/** Eight tabs on one ring, or on two shorter tiers where the screen is narrow. */
export function tabRing(active, narrow) {
  return narrow
    ? ring("top", "Phone sections", TABS.slice(0, 4), active, RING.narrowSag) + ring("tier", "More phone sections", TABS.slice(4), active, RING.narrowSag)
    : ring("top", "Phone sections", TABS, active, RING.sag);
}

export const consoleArc = (active, narrow) => ring("base", "Agent, messages, club and controls", CONSOLE, active, narrow ? RING.narrowSag : RING.sag);

/** Room and balance sit on plates beside the far rim, clear of its line. */
export function wings({ room, balance, connected, closeIcon }) {
  return `<div class="oh-wings">
    <span class="oh-wing op-room-pill">${esc(room)}</span>
    <span class="oh-wing oh-wing-right">
      ${connected && balance ? `<button class="op-spend-btn" data-nav="Fund" aria-label="Studio balance · ${esc(balance)}">
        <span>${esc(balance)}</span>
      </button>` : ""}
      <button class="op-close-btn" data-act="close" aria-label="Close phone">${closeIcon}</button>
    </span>
  </div>`;
}

/** A gap in the panel for a 3D piece. Its picture carries no information. */
export const stage = (kind, inner = "") => `<div class="oh-stage" data-holo="${kind}"${inner ? "" : ' aria-hidden="true"'}>${inner}</div>`;
export const deck = () => `<div class="oh-deck" data-holo="deck" aria-hidden="true"></div>`;

/** Twenty cells for how much of the campus this visitor has seen. */
export function ledBar(seen, total) {
  const count = Math.min(total, Math.max(0, Number(seen) || 0)), lit = count ? Math.max(1, Math.round(20 * count / total)) : 0;
  return `<div class="oh-led" role="img" aria-label="${count} of ${total} rooms visited"><span>${Array.from({ length: 20 }, (_, i) => `<i${i < lit ? ' class="on"' : ""}></i>`).join("")}</span><b>${count} / ${total} VISITED</b></div>`;
}

// ---- The map's beacons ----------------------------------------------------
export const mapCamera = { eye: [0, 3.05, 3.7], look: [0, .1, 0], fov: 34, fit: 1.36 };

/** Top of a room's beacon on the plate, in the scene's units. */
export function mapBeacon(i, n) {
  // Two circles and two heights keep up to fourteen labels apart on a phone.
  const a = Math.PI * 2 * i / Math.max(1, n) - Math.PI * .56, r = i % 2 ? .86 : 1.4;
  return [Math.cos(a) * r, i % 2 ? .12 : .3, Math.sin(a) * r];
}

/** Where that beacon lands in a stage of this size, in percent. */
export function mapPin(i, n, width, height) {
  const { eye, look, fov, fit } = mapCamera, p = mapBeacon(i, n);
  const minus = (a, b) => a.map((x, k) => x - b[k]), dot = (a, b) => a.reduce((s, x, k) => s + x * b[k], 0);
  const unit = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const back = unit(minus(eye, look)), right = unit(cross([0, 1, 0], back)), up = cross(back, right), v = minus(p, eye);
  const aspect = width / Math.max(1, height), tan = Math.tan(fov * Math.PI / 360), high = Math.max(tan, tan * fit / aspect), deep = -dot(v, back);
  return [50 + 50 * dot(v, right) / (deep * high * aspect), 50 - 50 * dot(v, up) / (deep * high)];
}

/** The section bar is shared by Studio, the pilot and communications. */
export function createSectionKeys(templates) {
  return (group, active, choices) => {
    const keys = choices.map(([id, label]) => (active === id ? templates.active : templates.idle)
      .replace("data-section-sub", `data-${group}-sub`)
      .replace("__KEY__", () => esc(id))
      .replace("__LABEL__", () => esc(label)));
    return `<div class="op-seg-row oh-sections" role="group" aria-label="${esc(group)} sections">${keys.join("")}</div>`;
  };
}

// The two readouts repeat state from the controls. Never use a simulated
// meter or a clock to describe a wallet, a model run or a live connection.
function instrument(piece) {
  let info;
  switch (piece.kind) {
    case "directory": info = ["Rooms", `${piece.matches.size} / ${piece.rooms.length}`]; break;
    case "audit": info = ["Stamps", `${[1, 2, 4, 8].filter(bit => piece.mask & bit).length} / 4`]; break;
    case "club": info = ["Dance", piece.move]; break;
    case "home": info = ["Space 12", `${piece.parts.length} / 16`]; break;
    case "copilot": info = ["Co-pilot", piece.active ? "Active" : "Idle"]; break;
    case "trophies": info = ["Earned", `${piece.earned} / ${piece.total}`]; break;
    case "passes": info = ["SUB 09", piece.admitted ? "Admitted" : "Pass"]; break;
    case "balance": info = ["Studio", "USDC"]; break;
    case "vault": info = ["Saved", piece.counts.reduce((a, b) => a + b, 0)]; break;
    case "catalog": info = ["Catalog", piece.count]; break;
    case "frame": info = [piece.motion ? "Video" : "Image", piece.size]; break;
    case "stack": info = ["Layers", piece.layers]; break;
    case "work": if (piece.stages) info = ["Stages", piece.stages]; break;
  }
  if (!info) return stage(piece.kind);
  return `<div class="oh-stage" data-holo="${piece.kind}" aria-hidden="true">
    <div class="oh-readout"><span>${esc(info[0])}</span><strong>${esc(info[1])}</strong></div>
  </div>`;
}

/** Home and Map position their own controls over the glass. The other views
 * share a split console, a full-width crown or a compact output shelf. */
export function phoneShell({ tab, lit, narrow, noScroll, side, top, compact, bodyHtml, ...plates }) {
  const piece = side || top || compact;
  const title = { Home: "Phone", Guide: "Controls", Fund: "Balance" }[lit] || esc(lit);
  const mode = side ? " split" : top ? " topped" : compact ? " compact" : "";
  return `
    <div class="op-backdrop" data-act="close"></div>
    <div class="op-frame" data-tab="${esc(tab)}" role="dialog" aria-modal="true" aria-label="Phone" tabindex="-1">
      <div class="op-body">
        <h2 class="op-brand oh-sr-brand">${title}</h2>
        ${wings(plates)}
        ${tabRing(lit, narrow)}
        <div class="oh-work${mode}">
          ${side ? instrument(side) : piece ? stage(piece.kind) : ""}
          <div class="op-content ${noScroll ? "noscroll" : ""}">${bodyHtml}</div>
        </div>
        ${consoleArc(lit, narrow)}
      </div>
    </div>`;
}

// Query on Tab so an opened picker, a disabled button or the shorter ring in
// landscape never leaves a stale endpoint. Leave native focus order in between.
export function keepPhoneFocus(event) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const frame = event.currentTarget;
  const keys = [...frame.querySelectorAll("button, a[href], input, textarea, select, iframe, summary, [tabindex], video[controls], audio[controls]")]
    .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") && el.getClientRects().length && el.ownerDocument.defaultView.getComputedStyle(el).visibility !== "hidden");
  const edge = event.shiftKey ? keys[0] : keys.at(-1);
  if (event.target !== edge && event.target !== frame) return;
  event.preventDefault();
  (event.shiftKey ? keys.at(-1) : keys[0])?.focus();
}
