/** Paints a room's screen on a 2D canvas. The canvas is the surface that hangs in the room. */
import { STAND_IN } from "./view.mjs";

export const WIDTH = 1600, HEIGHT = 1000;
export const THEME = Object.freeze({
  light: "#5cf0b0", warm: "#ffa08f", text: "#eefcf5", dim: "#9dbfb0", ground: "#03110c", card: "#082019", line: "rgba(92,240,176,.28)",
  mono: "ui-monospace, SFMono-Regular, Menlo, 'DejaVu Sans Mono', monospace", sans: "system-ui, 'Segoe UI', 'DejaVu Sans', sans-serif",
});
const EDGE = 56;

const fit = (ctx, text, most) => {
  if (ctx.measureText(text).width <= most) return text;
  const letters = [...text];
  let low = 0, high = letters.length;
  while (low < high) { const middle = (low + high + 1) >> 1; if (ctx.measureText(letters.slice(0, middle).join("") + "…").width <= most) low = middle; else high = middle - 1; }
  return letters.slice(0, low).join("") + "…";
};

/** `far` leaves out what can't be read from there, and says the rest larger. */
export function paint(ctx, model, { theme = THEME, far = false, picture = null, width = WIDTH, height = HEIGHT } = {}) {
  const t = { ...THEME, ...theme }, inner = width - EDGE * 2;
  const write = (text, x, y, color, font, most = inner, align = "left") => { ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = "alphabetic"; ctx.fillText(fit(ctx, text, most), x, y); };
  ctx.save();
  ctx.clearRect(0, 0, width, height);
  const ground = ctx.createLinearGradient(0, 0, 0, height);
  ground.addColorStop(0, t.card); ground.addColorStop(1, t.ground);
  ctx.globalAlpha = 0.92; ctx.fillStyle = ground; ctx.fillRect(0, 0, width, height); ctx.globalAlpha = 1;
  // The frame: a thin line all around, and its corners lit.
  ctx.strokeStyle = t.line; ctx.lineWidth = 3; ctx.strokeRect(10, 10, width - 20, height - 20);
  ctx.strokeStyle = t.light; ctx.lineWidth = 7;
  for (const [x, y, dx, dy] of [[10, 10, 1, 1], [width - 10, 10, -1, 1], [10, height - 10, 1, -1], [width - 10, height - 10, -1, -1]]) { ctx.beginPath(); ctx.moveTo(x + dx * 110, y); ctx.lineTo(x, y); ctx.lineTo(x, y + dy * 60); ctx.stroke(); }

  const busy = model.state === "working", tone = busy || model.state === "ready" ? t.light : model.state === "failed" ? t.warm : t.dim;
  if (far) {
    write(model.room, EDGE, 170, t.text, `600 104px ${t.sans}`);
    ctx.fillStyle = tone; ctx.beginPath(); ctx.arc(EDGE + 22, 292, 22, 0, 7); ctx.fill();
    write(model.status, EDGE + 74, 316, tone, `500 68px ${t.sans}`, inner - 74);
    if (model.lead) write(model.lead.title, EDGE, 520, t.text, `500 84px ${t.mono}`);
    const last = model.lead?.lines?.findLast((line) => line.trim() !== "");
    if (last) write(last, EDGE, 660, t.dim, `400 60px ${t.mono}`);
    if (model.stand_in) label(ctx, t, width, height, 60);
    ctx.restore();
    return;
  }

  write(model.room, EDGE, 92, t.text, `600 46px ${t.sans}`, inner * 0.5);
  ctx.textAlign = "right"; ctx.font = `500 32px ${t.sans}`;
  const status = fit(ctx, model.since ? `${model.status} · ${model.since}` : model.status, inner * 0.46);
  const wide = ctx.measureText(status).width;
  write(status, width - EDGE, 90, tone, `500 32px ${t.sans}`, inner * 0.5, "right");
  ctx.fillStyle = tone; ctx.beginPath(); ctx.arc(width - EDGE - wide - 26, 79, 10, 0, 7); ctx.fill();
  ctx.fillStyle = t.line; ctx.fillRect(EDGE, 122, inner, 2);

  const side = model.files.length > 0 || model.kinds.length > 0 || picture ? 380 : 0, main = inner - (side ? side + 40 : 0);
  let y = 178;
  const { lead } = model;
  if (lead) {
    write("›", EDGE, y, t.light, `700 38px ${t.mono}`);
    write(lead.title, EDGE + 38, y, t.text, `600 34px ${t.mono}`, main - 38);
    y += 44;
    write([lead.status, lead.time].filter(Boolean).join(" · "), EDGE + 38, y, lead.good ? t.dim : t.warm, `400 27px ${t.sans}`, main - 38);
    y += 26;
    const step = 33, floor = height - EDGE - (model.others.length > 0 ? 28 + model.others.length * 38 : 0), room = Math.max(0, Math.floor((floor - y - 20) / step));
    ctx.save(); ctx.beginPath(); ctx.rect(EDGE, y, main, floor - y); ctx.clip();
    (lead.lines ?? []).slice(-room).forEach((line, at, all) => write(line, EDGE, y + 38 + at * step, at === all.length - 1 && lead.running ? t.text : t.dim, `400 26px ${t.mono}`, main));
    ctx.restore();
    model.others.forEach((one, at) => write(`${one.title} · ${one.status.toLowerCase()}`, EDGE, floor + 40 + at * 38, t.dim, `400 26px ${t.mono}`, main));
  } else {
    write(model.status, width / 2, height / 2, t.dim, `500 48px ${t.sans}`, inner, "center");
  }
  if (side) {
    const x = width - EDGE - side;
    let down = 178;
    if (picture && picture.width > 0 && picture.height > 0) {
      const scale = Math.min(side / picture.width, 280 / picture.height), w = picture.width * scale, h = picture.height * scale;
      ctx.drawImage(picture, x, down - 30, w, h); ctx.strokeStyle = t.line; ctx.lineWidth = 2; ctx.strokeRect(x, down - 30, w, h);
      down += h + 40;
    }
    if (model.files.length > 0 || model.kinds.length > 0) {
      write("Files", x, down, t.light, `600 27px ${t.sans}`, side);
      const all = [...model.files.map((one) => [{ added: "+", changed: "~", removed: "−" }[one.change], one.name, one.size]), ...model.kinds.map((kind) => ["~", kind, ""])];
      for (const [sign, name, size] of all) {
        down += 40;
        if (down > height - EDGE) break;
        write(sign, x, down, sign === "−" ? t.warm : t.light, `600 26px ${t.mono}`, 24);
        ctx.font = `400 23px ${t.sans}`;
        const taken = size ? ctx.measureText(size).width + 14 : 0;
        write(name, x + 28, down, t.text, `400 25px ${t.mono}`, side - 28 - taken);
        if (size) write(size, x + side, down, t.dim, `400 23px ${t.sans}`, 120, "right");
      }
    }
  }
  if (model.stand_in) label(ctx, t, width, height, 26);
  ctx.restore();
}
/** It is part of the picture and not of the frame around it, so that no capture is without it. */
function label(ctx, t, width, height, letter) {
  ctx.font = `700 ${letter}px ${t.sans}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  const w = ctx.measureText(STAND_IN).width + letter * 1.6, h = letter * 1.8;
  ctx.fillStyle = t.warm; ctx.fillRect(width - 20 - w, height - 20 - h, w, h);
  ctx.fillStyle = t.ground; ctx.fillText(STAND_IN, width - 20 - w / 2, height - 20 - h / 2 + 1);
}
