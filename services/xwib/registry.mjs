// This is a reviewed registry, never an instruction to fetch an arbitrary manifest.
export const token = /^[A-Za-z0-9_-]{43}$/;
export const worldId = /^(?=.{1,48}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const isToken = (value) => typeof value === "string" && token.test(value);
export const isRecord = (obj) => !!obj && typeof obj === "object" && !Array.isArray(obj);
export const exact = (obj, keys) =>
  isRecord(obj) &&
  Object.keys(obj).length === keys.length &&
  keys.every((key) => Object.hasOwn(obj, key));

function validOrigin(value, local) {
  if (typeof value !== "string") return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    value === url.origin &&
    (url.protocol === "https:" ||
      (local && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  );
}

// Compare flat records with their original field counts. JSON.parse collapses
// duplicate names, including aliases written with different Unicode escapes.
const fieldCount = (raw) => (raw.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? []).length;
const routeFields = ["world", "label", "origin", "admit"];

// Worker secrets are write-only. One secret per world lets an operator add,
// replace or remove a partner without knowing anyone else's credential. A bad
// one closes its own world and leaves guests of every other world alone.
const keyPrefix = "XWIB_KEY_";
export const keyName = (world) => keyPrefix + world.toUpperCase().replaceAll("-", "_");
function readSecrets(env) {
  const raw = env?.XWIB_SECRETS ?? "{}";
  if (typeof raw !== "string") throw Error("Invalid or duplicate credential");
  const shared = JSON.parse(raw);
  const entries = isRecord(shared) ? Object.entries(shared) : [];
  if (
    !isRecord(shared) ||
    entries.length > 512 ||
    fieldCount(raw) !== entries.length ||
    new Set(Object.values(shared)).size !== entries.length ||
    !entries.every(([world, secret]) => worldId.test(world) && isToken(secret))
  )
    throw Error("Invalid or duplicate credential");
  const secrets = new Map(entries);
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(keyPrefix)) continue;
    const world = name.slice(keyPrefix.length).toLowerCase().replaceAll("_", "-");
    if (!worldId.test(world) || keyName(world) !== name) continue;
    // Never fall back to an older shared key behind the operator's back.
    if (isToken(value)) secrets.set(world, value);
    else secrets.delete(world);
  }
  return secrets;
}

export function registry(env, local = false) {
  const origin = env.XWIB_ORIGIN;
  if (typeof env?.XWIB_ROUTES !== "string") throw Error("Invalid portal configuration");
  const worlds = JSON.parse(env.XWIB_ROUTES);
  const secrets = readSecrets(env);
  if (
    !validOrigin(origin, local) ||
    !Array.isArray(worlds) ||
    worlds.length > 512 ||
    fieldCount(env.XWIB_ROUTES) !== worlds.length * routeFields.length
  )
    throw Error("Invalid portal configuration");

  // Two worlds with one key could act for each other. Neither server is trusted
  // until the keys differ again, not even for visits that already exist.
  const uses = new Map();
  for (const secret of secrets.values()) uses.set(secret, (uses.get(secret) ?? 0) + 1);
  const routes = new Map();
  const origins = new Set([origin]);
  const slugs = new Set();
  for (const row of worlds) {
    if (
      !exact(row, routeFields) ||
      typeof row.world !== "string" ||
      !worldId.test(row.world) ||
      slugs.has(row.world) ||
      typeof row.label !== "string" ||
      !/^[\p{L}\p{N}][\p{L}\p{N} .'&-]{0,47}$/u.test(row.label) ||
      typeof row.admit !== "boolean" ||
      !validOrigin(row.origin, local) ||
      origins.has(row.origin)
    ) {
      throw Error("Invalid or duplicate portal");
    }
    slugs.add(row.world);
    origins.add(row.origin);
    // A route without a usable key is reserved and closed, whatever it asks.
    // Paired closed routes remain available for existing visits to return.
    const secret = secrets.get(row.world);
    if (!secret) continue;
    const own = uses.get(secret) === 1;
    routes.set(row.world, { ...row, secret: own ? secret : null, admit: row.admit && own });
  }
  return { origin, routes };
}

export function discovery(origin) {
  return {
    protocol: "xwib-guest/1",
    origin,
    preview: "/world/portal?mode=preview",
    start: "/xwib/start",
    api: "/xwib/v1/",
    transport: "https",
    authentication: "registered-server-bearer",
    room: "002",
    landing: "stationary",
    appearance: "stock",
    capabilities: ["guest", "return", "status", "cancel"],
    fallback: "/world?room=002",
  };
}
