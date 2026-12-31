/**
 * One build for Lattice (spawn.lattice.build.v1): a whole room, a 3D model or a pack of them.
 *
 * Every way in ends in this one format: an agent's spawn_lattice_submit, a contributor's pull request
 * and a maintainer's own work. The same file is checked in the repository (lattice/builds.mjs), by the
 * backend when an agent submits, and once more by the push (services/lattice-sync-worker) before
 * anything is written. It imports nothing, so all three can load it as it is.
 *
 * A build's digest covers every field, and every model file through its SHA-256. A maintainer approves
 * a digest, so any later edit is a different build that nobody has approved.
 */
export const BUILD_SCHEMA = "spawn.lattice.build.v1";
export const APPROVED_SCHEMA = "spawn.lattice.approved-builds.v1";
export const MAX_BUILD_BYTES = 64 * 1024;
export const MAX_GLB_BYTES = 6 * 1024 * 1024;
export const MAX_PART_TRIS = 10_000;
export const MAX_ROOM_TRIS = 30_000;
export const MAX_PARTS = 36;
export const MAX_PLACEMENTS = 24;
export const MAX_LIGHTS = 12;
export const MAX_MODELS = 26;
export const LICENSES = ["CC0-1.0", "MIT", "Apache-2.0", "Original"];
/** Lattice's C12 holds 32 rooms, and its own Switchyard keeps one of them whether or not it came from here. */
export const MAX_ROOMS = 32;
export const HOME_ROOM_ID = "switchyard";
/** Tracks already cleared for rooms, as in lattice-audio.ts. Both are in the game. */
export const MUSIC_TRACKS = ["ft17_soft_tape_v1", "ft17_mech_pulse_v1"];

/** Same values as LATTICE_SHAPES and LATTICE_ENVELOPE in lattice-bridge.ts; tests/lattice-build.test.ts compares them. */
export const SHAPES = [
  "box", "metal", "sphere", "cylinder", "ring", "halo", "neon", "orb", "pillar", "lamp",
  "tree", "planter", "palm", "sofa", "stool", "table", "shelves", "screen", "terminal",
  "speaker", "rug", "arch", "arcade", "fountain", "sculpture", "aquarium", "console",
  "bench", "desk", "light", "tile", "cone",
];
export const ENVELOPE = {
  half_x: 8.64,
  half_z: 6.54,
  max_y: 5.7,
  max_dimension: 24,
  entrance_half_x: 1.58,
  entrance_front_z: 3.88,
  entrance_bottom_below: 3.5,
  entrance_top_above: 0.065,
};

const ID = /^(?=.{3,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROOM_NAME = /^(?=.{3,24}$)[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const MODEL_ID = /^[a-z0-9_]{3,64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const COLOUR = /^#[0-9a-f]{6}$/;
const FILE = /^[a-z0-9][a-z0-9_-]{0,80}\.glb$/;
/** A Spawn handle as the game shows it: no @ and no spaces. Whether it exists, and is the maker's, is for a person to confirm. */
const MAKER = /^[A-Za-z0-9_-]{2,40}$/;

/** Spawn's rules keep coins, wallets, prices and outside links out of its games, so a build carries none. */
const BLOCKED = [
  [/https?:|\bwww\.|\bt\.me\b|\bdiscord\.gg\b|(?:^|[^\p{L}\p{N}.])[\p{L}\p{N}-]+\.(?:com|co|io|xyz|fun|gg|app|net|org|me|ai|dev|link|ly|finance|exchange)(?![\p{L}\p{N}])/iu, "a link"],
  [/(?:^|\s)@[\p{L}\p{N}_]/u, "an @handle"],
  [/(?:^|[^\p{L}])(?:airdrops?|bitcoin|blockchains?|btc|coins?|crypto\p{L}*|eth|ethereum|memecoins?|nfts?|presale|pumpfun|sol|solana|tokens?|usdc|usdt|wallets?|web3)(?:$|[^\p{L}])/iu, "a crypto word"],
  [/\$\p{L}/u, "a ticker"],
  [/[$€£¥]\s?\d|(?:^|[^\p{L}\p{N}])\d[\d.,]*\s?(?:usd|eur|gbp|dollars?|euros?)(?:$|[^\p{L}])/iu, "a price"],
  [/[1-9A-HJ-NP-Za-km-z]{32,}|0x[0-9a-f]{40}/iu, "a wallet-like address"],
  [/\b(?:room|owner)_[0-9a-f]{16,}\b/, "a private id"],
  [/[<>`]|javascript:|\bfunction\s*\(|=>/i, "code"],
];

/** What a piece of text holds that may not enter the game, or null. */
export function blockedText(text) {
  const plain = text.normalize("NFKC");
  return BLOCKED.find(([pattern]) => pattern.test(plain))?.[1] ?? null;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const inRange = (v, min, max) => isNumber(v) && v >= min && v <= max;

/** Unknown fields are refused, so nothing travels with a build that no check has looked at. */
function onlyFields(value, allowed, at, errors) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) errors.push(`${at} has a field that isn't part of the format`);
}

/** The server's own placement rule: inside the room, under the roof, entrance lane clear. */
export function placementErrors([x, y, z, turn], [w, h, d], at, { light = false } = {}) {
  if (![x, y, z, turn, w, h, d].every(isNumber)) return [`${at} needs numbers for position, turn and size`];
  const e = ENVELOPE;
  const slack = 1e-9;
  const rad = ((turn % 360) * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const hx = (w * cos + d * sin) / 2;
  const hz = (w * sin + d * cos) / 2;
  const errors = [];
  if (Math.abs(x) + hx > e.half_x + slack || Math.abs(z) + hz > e.half_z + slack) errors.push(`${at} reaches outside the room`);
  if (y < 0 || y + h > e.max_y + slack) errors.push(`${at} must stay between the floor and ${e.max_y} m`);
  if (
    !light && y < e.entrance_bottom_below && y + h > e.entrance_top_above &&
    x - hx < e.entrance_half_x && x + hx > -e.entrance_half_x && z + hz > e.entrance_front_z + slack
  ) errors.push(`${at} blocks the entrance`);
  return errors;
}

function modelErrors(model, at) {
  if (!isObject(model)) return [`${at} must be an object`];
  const errors = [];
  onlyFields(model, ["id", "role", "sha256", "bytes", "tris", "size_m", "fallback_shape", "license", "source", "file"], at, errors);
  if (typeof model.id !== "string" || !MODEL_ID.test(model.id)) errors.push(`${at}.id must be 3-64 small letters, digits or _`);
  const part = model.role === "part";
  if (!["part", "shell", "exterior"].includes(model.role)) errors.push(`${at}.role must be part, shell or exterior`);
  if (typeof model.sha256 !== "string" || !SHA256.test(model.sha256)) errors.push(`${at}.sha256 must be the file's SHA-256`);
  if (!isInt(model.bytes, 1, MAX_GLB_BYTES)) errors.push(`${at}.bytes must be at most ${MAX_GLB_BYTES}`);
  if (!isInt(model.tris, 1, part ? MAX_PART_TRIS : MAX_ROOM_TRIS)) errors.push(`${at}.tris must be at most ${part ? MAX_PART_TRIS : MAX_ROOM_TRIS}`);
  if (!Array.isArray(model.size_m) || model.size_m.length !== 3 || !model.size_m.every((n) => inRange(n, Number.MIN_VALUE, part ? ENVELOPE.max_dimension : 200)))
    errors.push(`${at}.size_m must be [width, height, depth] in metres`);
  if (part ? !SHAPES.includes(model.fallback_shape) : model.fallback_shape !== null)
    errors.push(`${at}.fallback_shape must be ${part ? "a piece Lattice stocks" : "null for a shell or exterior"}`);
  if (!LICENSES.includes(model.license)) errors.push(`${at}.license must be one of ${LICENSES.join(", ")}`);
  if (typeof model.source !== "string" || model.source.trim().length < 3 || model.source.length > 240) errors.push(`${at}.source must say how it was made (3-240 characters)`);
  if (model.file !== undefined && (typeof model.file !== "string" || !FILE.test(model.file))) errors.push(`${at}.file must be a plain .glb file name`);
  return errors;
}

function roomErrors(room, models) {
  if (!isObject(room)) return ["room must be an object"];
  const errors = [];
  onlyFields(room, ["name", "tint", "guide", "bays", "parts", "models", "shell", "exterior", "lights", "audio"], "room", errors);
  if (typeof room.name !== "string" || !ROOM_NAME.test(room.name)) errors.push("room.name must be 3-24 capitals, digits and single hyphens");
  if (!isInt(room.tint, 0, 4)) errors.push("room.tint must be 0-4");
  if (!isInt(room.guide, 0, 6)) errors.push("room.guide must be 0-6");
  if (!Array.isArray(room.bays) || room.bays.length !== 8 || !room.bays.every((b) => isInt(b, 0, 9))) errors.push("room.bays must be eight numbers from 0 to 9");

  const parts = Array.isArray(room.parts) ? room.parts : [];
  if (parts.length < 1 || parts.length > MAX_PARTS) errors.push(`room.parts must hold 1 to ${MAX_PARTS} pieces`);
  parts.slice(0, MAX_PARTS).forEach((part, i) => {
    const at = `room.parts[${i}]`;
    if (!Array.isArray(part) || part.length !== 10) return errors.push(`${at} must be [shape, x, y, z, width, height, depth, turn, colour, action]`);
    const [shape, x, y, z, w, h, d, turn, colour, action] = part;
    if (!SHAPES.includes(shape)) errors.push(`${at} has a shape Lattice doesn't stock`);
    if (typeof colour !== "string" || !COLOUR.test(colour)) errors.push(`${at} colour must look like #58635a`);
    if (!isInt(action, 0, 7) || (shape === "light" && action !== 0)) errors.push(`${at} action must be 0-7, and 0 for a light`);
    if (![w, h, d].every((n) => inRange(n, Number.MIN_VALUE, ENVELOPE.max_dimension))) errors.push(`${at} sizes must be above 0 and at most ${ENVELOPE.max_dimension}`);
    errors.push(...placementErrors([x, y, z, turn], [w, h, d], at, { light: shape === "light" }));
  });

  const byId = new Map(models.filter(isObject).map((m) => [m.id, m]));
  const used = new Set();
  const placed = new Set();
  const rows = Array.isArray(room.models) ? room.models : [];
  if (!Array.isArray(room.models) || rows.length > MAX_PLACEMENTS) errors.push(`room.models must hold at most ${MAX_PLACEMENTS} placements`);
  rows.slice(0, MAX_PLACEMENTS).forEach((row, i) => {
    const at = `room.models[${i}]`;
    if (!Array.isArray(row) || row.length !== 3) return errors.push(`${at} must be [piece number, model id, glow]`);
    const [index, id, glow] = row;
    const part = isInt(index, 0, parts.length - 1) ? parts[index] : null;
    const model = byId.get(id);
    if (!part || placed.has(index)) errors.push(`${at} must point at one piece that has no other model`);
    if (!model || model.role !== "part") errors.push(`${at} names a model that isn't in this build's models as a part`);
    if (!inRange(glow, 0, 3)) errors.push(`${at} glow must be 0-3`);
    placed.add(index);
    used.add(id);
    if (!Array.isArray(part) || !model || !Array.isArray(model.size_m)) return;
    if (part[0] !== model.fallback_shape) errors.push(`${at} ${id} replaces a ${model.fallback_shape}, not a ${part[0]}`);
    errors.push(...placementErrors([part[1], part[2], part[3], part[7]], model.size_m, `${at} (${id})`));
  });
  for (const role of ["shell", "exterior"]) {
    const row = room[role];
    if (row === null) continue;
    if (!Array.isArray(row) || row.length !== 2 || byId.get(row[0])?.role !== role || !inRange(row[1], 0, 3)) errors.push(`room.${role} must be null or [${role} model id, glow]`);
    else used.add(row[0]);
  }
  for (const id of byId.keys()) if (!used.has(id)) errors.push(`models lists ${id}, but the room doesn't use it`);

  const lights = Array.isArray(room.lights) ? room.lights : [];
  if (!Array.isArray(room.lights) || lights.length > MAX_LIGHTS) errors.push(`room.lights must hold at most ${MAX_LIGHTS} lights`);
  lights.slice(0, MAX_LIGHTS).forEach((light, i) => {
    const [kind, x, y, z, colour, intensity, range, cone] = Array.isArray(light) && light.length === 8 ? light : [];
    const ok = (kind === "point" ? cone === 0 : kind === "spot" && inRange(cone, 10, 120)) &&
      inRange(x, -ENVELOPE.half_x, ENVELOPE.half_x) && inRange(y, 0, ENVELOPE.max_y) && inRange(z, -ENVELOPE.half_z, ENVELOPE.half_z) &&
      typeof colour === "string" && COLOUR.test(colour) && inRange(intensity, 0, 20) && inRange(range, 0.5, 16);
    if (!ok) errors.push(`room.lights[${i}] must be [point or spot, x, y, z, colour, strength 0-20, range 0.5-16, cone 10-120 or 0 for a point]`);
  });
  if (room.audio !== undefined) {
    if (!isObject(room.audio)) errors.push("room.audio must be a cleared track, or left out for none");
    else {
      onlyFields(room.audio, ["track_id", "volume"], "room.audio", errors);
      if (!MUSIC_TRACKS.includes(room.audio.track_id)) errors.push("room.audio must name a cleared track");
      if (!inRange(room.audio.volume, 0, 1)) errors.push("room.audio.volume must be 0-1");
    }
  }
  return errors;
}

/** Everything wrong with a build, in plain words. Empty when it may be reviewed. */
export function buildErrors(build) {
  if (!isObject(build)) return ["a build must be a JSON object"];
  const errors = [];
  onlyFields(build, ["schema_version", "id", "kind", "rev", "title", "summary", "made_by", "license", "source", "upload_ok", "room", "models"], "the build", errors);
  if (build.schema_version !== BUILD_SCHEMA) errors.push(`schema_version must be ${BUILD_SCHEMA}`);
  if (typeof build.id !== "string" || !ID.test(build.id)) errors.push("id must be 3-40 small letters, digits and single hyphens");
  if (!isInt(build.rev, 1, 1_000_000)) errors.push("rev must be a whole number from 1; raise it with every change");
  for (const [field, min, max] of [["title", 3, 60], ["summary", 10, 500], ["source", 3, 240]])
    if (typeof build[field] !== "string" || build[field].trim().length < min || build[field].length > max) errors.push(`${field} must be ${min}-${max} characters`);
  if (typeof build.made_by !== "string" || !MAKER.test(build.made_by)) errors.push("made_by must be the maker's Spawn handle, without the @: 2-40 letters, digits, _ or -");
  if (!LICENSES.includes(build.license)) errors.push(`license must be one of ${LICENSES.join(", ")}`);
  if (build.upload_ok !== true) errors.push("upload_ok must be true: the maker agrees that this goes into a Spawn game, under the lasting license in Spawn's terms");

  const models = Array.isArray(build.models) ? build.models : [];
  if (!Array.isArray(build.models) || models.length > MAX_MODELS) errors.push(`models must be a list of at most ${MAX_MODELS}`);
  models.slice(0, MAX_MODELS).forEach((model, i) => errors.push(...modelErrors(model, `models[${i}]`)));
  for (const field of ["id", "sha256"]) {
    const values = models.map((m) => m?.[field]);
    if (new Set(values).size !== values.length) errors.push(`two models share a ${field}`);
  }
  if (build.kind === "room") errors.push(...roomErrors(build.room, models));
  else if (build.kind !== "model") errors.push("kind must be room or model");
  else if (build.room !== undefined || models.length === 0) errors.push("a model build holds one or more models and no room");

  const scan = (value, at) => {
    if (typeof value === "string") {
      const found = blockedText(value);
      if (found) errors.push(`${at} holds ${found}, which can't go into the game`);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) if (key !== "sha256") scan(item, at ? `${at}.${key}` : key);
    }
  };
  scan(build, "");
  return errors;
}

/** The same JSON whatever order the keys were written in. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** SHA-256 of any JSON value in its canonical form. An approval names this for a build. */
export async function buildDigest(value) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(value))));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A room build from the room's public interior (spawn.bridge.interior.v1) and the catalog entries of
 * its models. Throws rather than leave something out: a model the catalog doesn't know is an error.
 */
export function buildFromInterior(interior, assets, { name, id = name?.toLowerCase(), title, summary, made_by, license = "Original", source, upload_ok }) {
  if (interior?.version !== "spawn.bridge.interior.v1") throw new Error("not a spawn.bridge.interior.v1 room");
  const catalog = new Map(assets.map((a) => [a.sha256, a]));
  const models = new Map();
  const use = ([, assetId, sha256, , glow]) => {
    const a = catalog.get(sha256);
    if (!a) throw new Error(`the catalog has no entry for ${assetId}`);
    models.set(a.id, {
      id: a.id, role: a.role, sha256, bytes: a.bytes, tris: a.tris, size_m: [...a.size_m], fallback_shape: a.fallback_shape,
      // Older catalog entries describe an original work in a sentence.
      license: /^Original\b/.test(a.license) ? "Original" : a.license,
      source: a.source,
    });
    return glow ?? 1;
  };
  const placements = JSON.parse(interior.assets_json).map((row) => [row[0], row[1], use(row)]);
  const structure = Object.fromEntries(JSON.parse(interior.room_assets_json).map((row) => [row[0], [row[1], use(row)]]));
  const audio = JSON.parse(interior.audio_json ?? "null");
  return {
    schema_version: BUILD_SCHEMA, id, kind: "room", rev: interior.interior_rev, title, summary, made_by, license, source, upload_ok,
    room: {
      name, tint: interior.tint, guide: interior.guide, bays: interior.bays_csv.split(",").map(Number),
      parts: JSON.parse(interior.parts_json), models: placements,
      shell: structure.shell ?? null, exterior: structure.exterior ?? null,
      lights: JSON.parse(interior.lights_json),
      ...(audio ? { audio: { track_id: audio.track_id, volume: audio.volume } } : {}),
    },
    models: [...models.values()],
  };
}

/**
 * What the game's own file holds for one approved build: everything it draws and credits, and no more.
 * The game finds models by hash, so here `models` rows are [piece number, sha256, glow], and shell and
 * exterior are [sha256, glow].
 */
export function gameEntry(build) {
  const { id, kind, rev, title, made_by, license } = build;
  const sha = new Map(build.models.map((m) => [m.id, m.sha256]));
  const byHash = (row) => row && [sha.get(row[0]), row[1]];
  const room = build.room && {
    ...build.room,
    models: build.room.models.map(([piece, model, glow]) => [piece, sha.get(model), glow]),
    shell: byHash(build.room.shell), exterior: byHash(build.room.exterior),
  };
  return {
    id, kind, rev, title, made_by, license, ...(room ? { room } : {}),
    models: build.models.map(({ id, role, sha256, size_m, fallback_shape }) => ({ id, role, sha256, size_m, fallback_shape })),
  };
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

/** Problems with the list of approvals itself. Whether a digest still matches is checked against each build. */
export function approvedListErrors(list) {
  if (!isObject(list) || list.schema_version !== APPROVED_SCHEMA || !Array.isArray(list.builds)) return [`must be a ${APPROVED_SCHEMA} document`];
  const errors = [];
  onlyFields(list, ["schema_version", "builds"], "approved-builds", errors);
  list.builds.forEach((entry, i) => {
    const ok = isObject(entry) && Object.keys(entry).sort().join() === "approved_by,approved_on,digest,id,rev" &&
      typeof entry.id === "string" && ID.test(entry.id) && isInt(entry.rev, 1, 1_000_000) &&
      typeof entry.digest === "string" && SHA256.test(entry.digest) &&
      typeof entry.approved_by === "string" && /^[A-Za-z0-9-]{1,39}$/.test(entry.approved_by) && isIsoDate(entry.approved_on);
    if (!ok) errors.push(`builds[${i}] must hold id, rev, digest, approved_by and approved_on`);
  });
  if (new Set(list.builds.map((b) => b?.id)).size !== list.builds.length) errors.push("a build is approved twice");
  return errors;
}
