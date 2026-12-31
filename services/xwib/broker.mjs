import { discovery, exact, isRecord, isToken, registry } from "./registry.mjs";

const encoder = new TextEncoder();
function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("/", "_")
    .replaceAll("+", "-")
    .replaceAll("=", "");
}
export const random = () =>
  base64url(crypto.getRandomValues(new Uint8Array(32)));
export const digest = async (value) =>
  base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(value)),
    ),
  );

const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "cross-origin-resource-policy": "same-origin",
};
const json = (body, status = 200) => Response.json(body, { status, headers });
const fail = (error, status = 400) => json({ error }, status);

// A visitor opens /xwib/start directly, so they need words and not JSON. Name
// no world and offer no link: this page must work for unregistered callers.
const closed = [
  "This portal is closed",
  "SPAWN isn\u2019t taking visitors from this link right now.",
];
const notices = {
  slow_down: ["Please wait a minute", "Too many visits started from your network. Try again in a minute."],
  too_many_launches: [
    "Please wait five minutes",
    "You have several unfinished visits. Try again once they have expired.",
  ],
  portal_unavailable: ["Portal unavailable", "SPAWN couldn\u2019t open the portal. Try again in a minute."],
};
export function refuse(path, error, status) {
  if (path !== "/xwib/start") return fail(error, status);
  const [title, text] = notices[error] ?? closed;
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · SPAWN</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1717;color:#f4f8f6;font:17px/1.55 system-ui,sans-serif}main{max-width:32rem;padding:1.5rem}h1{line-height:1.15}</style>
<main><h1>${title}</h1><p>${text}</p><p>Nothing was shared and nothing changed in your world. Use your browser\u2019s Back button to return to it.</p></main></html>`,
    {
      status,
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": headers["content-security-policy"] + "; style-src 'unsafe-inline'",
        "x-xwib-error": error,
      },
    },
  );
}

function redirect(url, cookies = []) {
  const h = new Headers({ ...headers, location: url.href });
  for (const cookie of cookies) h.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers: h });
}

function cookie(request, name) {
  const all = (request.headers.get("cookie") || "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith(name + "="));
  return all.length === 1 ? all[0].slice(name.length + 1) : "";
}

function query(url, keys) {
  const { searchParams: q } = url;
  if (q.size !== keys.length || !keys.every((k) => q.has(k)))
    return null;
  return Object.fromEntries(q);
}

async function readJson(request) {
  const length = request.headers.get("content-length");
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
      "application/json" ||
    !request.body ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > 2048))
  )
    return null;
  const reader = request.body.getReader();
  let size = 0;
  const bytes = new Uint8Array(2048);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      void reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  let raw, obj;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  // Flat messages only. Reject duplicate names, including escaped aliases.
  if (
    !isRecord(obj) ||
    Object.keys(obj).length !==
      (raw.match(/"(?:[^"\\]|\\.)*"\s*:/g) || []).length
  )
    return null;
  return obj;
}

function authorized(request, secret) {
  if (!isToken(secret)) return false; // This world has no key of its own.
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.length !== 7 + secret.length)
    return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++)
    diff |= auth.charCodeAt(i + 7) ^ secret.charCodeAt(i);
  return diff === 0;
}

// local is supplied only by the loopback test harness, never via request or env.
export function createBroker(env, transact, { local = false } = {}) {
  const { origin, routes } = registry(env, local);
  const secure = origin.startsWith("https:");
  const prefix = (secure ? "__Host-" : "") + "xwib-";
  const set = (name, value, ttl) =>
    name +
    "=" +
    value +
    "; Path=/; Max-Age=" +
    ttl +
    "; HttpOnly; SameSite=Lax" +
    (secure ? "; Secure" : "");

  async function process(request) {
    const url = new URL(request.url);
    if (url.origin !== origin) return fail("wrong_host", 403);
    const path = url.pathname;
    if (request.method === "GET" && path === "/.well-known/xwib-world.json") {
      return json(discovery(origin));
    }
    if (path === "/xwib/start" || path === "/xwib/arrive") {
      if (request.method !== "GET") return fail("method", 405);
      const start = path === "/xwib/start";
      const q = query(
        url,
        start ? ["world"] : ["world", "visit", "state", "code"],
      );
      if (!q) return refuse(path, "invalid_request", 400);
      const route = routes.get(q.world);
      if (!route?.admit) return refuse(path, "admission_closed", 403);
      // A launch is scoped to its random state, including concurrent visits
      // from the same world. Bound pending cookies until they expire.
      const initPrefix = prefix + "init-";
      if (start) {
        const pending = (request.headers.get("cookie") || "")
          .split(";")
          .filter((pair) => pair.trim().startsWith(initPrefix));
        if (pending.length >= 8) return refuse(path, "too_many_launches", 429);
        const state = random();
        const proof = [route.world, state, random()].join(".");
        const to = new URL("/xwib/authorize", route.origin);
        to.search = new URLSearchParams({
          state,
          challenge: await digest(proof),
        });
        return redirect(to, [set(initPrefix + state, proof, 300)]);
      }
      if (![q.state, q.visit, q.code].every(isToken))
        return fail("wrong_session", 403);
      const init = initPrefix + q.state;
      // A retry can arrive before or after the original 303 set its cookies.
      // The transaction still checks the original grant and its deadline.
      const proof = cookie(request, init) || cookie(request, prefix + q.visit);
      const [slug, state, nonce, extra] = proof.split(".");
      if (
        extra !== undefined ||
        slug !== route.world ||
        state !== q.state ||
        !isToken(nonce)
      )
        return fail("wrong_session", 403);
      const result = await transact({
        action: "arrive",
        visit: q.visit,
        world: route.world,
        origin: route.origin,
        admit: route.admit,
        state,
        proof: await digest(proof),
        codeHash: await digest(q.code),
      });
      if (result.status !== 200) return json(result.body, result.status);
      const landing = new URL("/world/portal", origin);
      landing.searchParams.set("visit", q.visit);
      return redirect(landing, [
        set(init, "", 0),
        set(prefix + q.visit, proof, 2100),
      ]);
    }

    if (!/^\/xwib\/v1\/(?:session|prepare|redeem|status|abort)$/.test(path))
      return fail("unknown_endpoint", 404);
    if (request.method !== "POST") return fail("method", 405);
    if (url.search) return fail("invalid_request");
    const body = await readJson(request);
    if (!body) return fail("invalid_request");
    if (!isToken(body.visit)) return fail("invalid_visit");
    const visit = body.visit;
    const op = path.slice("/xwib/v1/".length);
    let cmd, route;
    if (op === "session") {
      if (
        request.headers.get("origin") !== origin ||
        request.headers.has("authorization")
      )
        return fail("wrong_origin", 403);
      const proof = cookie(request, prefix + visit);
      const [slug, state, nonce, extra] = proof.split(".");
      route = routes.get(slug);
      if (!route || !isToken(state) || !isToken(nonce) || extra !== undefined)
        return fail("wrong_session", 403);
      const action = body.action;
      if (
        action === "status"
          ? !exact(body, ["action", "visit"])
          : !["activate", "leave", "cancel"].includes(action) ||
            !exact(body, ["action", "visit", "generation"]) ||
            !Number.isSafeInteger(body.generation) ||
            body.generation < 0
      )
        return fail("invalid_action");
      cmd = {
        action,
        browser: true,
        proof: await digest(proof),
        generation: body.generation,
      };
      if (action === "leave") cmd.newCode = random();
    } else {
      route = routes.get(body.world);
      if (
        !route ||
        request.headers.has("origin") ||
        !authorized(request, route.secret)
      )
        return fail("unauthorized", 401);
      const fields =
        op === "prepare"
          ? ["state", "challenge", "codeHash", "returnChallenge"]
          : op === "redeem"
            ? ["code", "returnVerifier"]
            : [];
      if (
        !exact(body, ["world", "visit", ...fields]) ||
        !fields.every((k) => isToken(body[k]))
      )
        return fail("invalid_request");
      cmd = { action: op };
      if (op === "prepare") Object.assign(cmd, body);
      if (op === "redeem")
        Object.assign(cmd, {
          code: body.code,
          codeHash: await digest(body.code),
          proof: await digest(body.returnVerifier),
        });
    }
    const result = await transact({
      ...cmd,
      visit,
      world: route.world,
      origin: route.origin,
      admit: route.admit,
    });
    if (result.status !== 200) return json(result.body, result.status);
    return json({ ...result.body, label: route.label });
  }
  return async (request) => {
    try {
      return await process(request);
    } catch {
      const path = new URL(request.url).pathname;
      return refuse(path, "portal_unavailable", 503);
    }
  };
}
