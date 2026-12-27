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
  const url = new URL(value);
  return (
    value === url.origin &&
    (url.protocol === "https:" ||
      (local && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))
  );
}

// Compare flat records with their original field counts. JSON.parse collapses
// duplicate names, including aliases written with different Unicode escapes.
const fieldCount = (raw) => (raw.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? []).length;
const routeFields = ["world", "label", "origin", "admit"];

export function registry(env, local = false) {
  const origin = env.XWIB_ORIGIN;
  const worlds = JSON.parse(env.XWIB_ROUTES);
  const secrets = JSON.parse(env.XWIB_SECRETS);
  const credentials = isRecord(secrets) && Object.entries(secrets);
  if (
    !validOrigin(origin, local) ||
    !Array.isArray(worlds) ||
    worlds.length > 512 ||
    fieldCount(env.XWIB_ROUTES) !== worlds.length * routeFields.length ||
    !credentials ||
    credentials.length > 512 ||
    fieldCount(env.XWIB_SECRETS) !== credentials.length
  )
    throw Error("Invalid portal configuration");

  // An independently staged secret must still be valid and unique.
  const keys = new Set();
  for (const [world, secret] of credentials) {
    if (!worldId.test(world) || !isToken(secret) || keys.has(secret))
      throw Error("Invalid or duplicate credential");
    keys.add(secret);
  }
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
    // Reserve closed routes during setup without exposing an unkeyed endpoint.
    // Paired closed routes remain available for existing visits to return.
    if (!Object.hasOwn(secrets, row.world)) {
      if (row.admit) throw Error("Missing portal credential");
      continue;
    }
    routes.set(row.world, { ...row, secret: secrets[row.world] });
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
