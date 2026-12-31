import test from "node:test";
import assert from "node:assert/strict";
import { createBroker, digest, random } from "../broker.mjs";
import { registry } from "../registry.mjs";
import { transition, PREPARE_MS, VISIT_MS, RETURN_MS } from "../visit.mjs";
import edge from "./edge.mjs";

function setup() {
  const origin = "https://spawn.example";
  const route = {
    world: "garden",
    label: "Garden",
    origin: "https://garden.example",
    admit: true,
  };
  const secret = random();
  const env = {
    XWIB_ORIGIN: origin,
    XWIB_ROUTES: JSON.stringify([route]),
    XWIB_SECRETS: JSON.stringify({ garden: secret }),
  };
  const records = new Map();
  let now = 12345678;
  const apply = async (command) => {
    const id = command.world + "/" + command.visit;
    const { record, ...result } = transition(records.get(id), command, now);
    if (record) records.set(id, record);
    return result;
  };
  const fetch = (path, init) =>
    createBroker(env, apply)(new Request(origin + path, init));
  const post = (path, data, headers) =>
    fetch("/xwib/v1/" + path, {
      method: "POST",
      body: typeof data === "string" ? data : JSON.stringify(data),
      headers: { "content-type": "application/json", ...headers },
    });
  const visit = random(),
    code = random(),
    returnVerifier = random();
  const auth = { authorization: "Bearer " + secret };
  const partner = (action, extra = {}) =>
    post(action, { world: route.world, visit, ...extra }, auth);
  return {
    env,
    origin,
    route,
    auth,
    post,
    records,
    visit,
    partner,
    fetch,
    advance: (ms) => (now += ms),
    async begin() {
      const start = await fetch("/xwib/start?world=garden");
      const params = Object.fromEntries(
        new URL(start.headers.get("location")).searchParams,
      );
      const proof = start.headers.get("set-cookie").split(";")[0];
      const prepare = {
        ...params,
        codeHash: await digest(code),
        returnChallenge: await digest(returnVerifier),
      };
      const grant = await partner("prepare", prepare);
      assert.equal(grant.status, 200);
      const arrive = (cookie = proof, overrides = {}) =>
        fetch(
          "/xwib/arrive?" +
            new URLSearchParams({
              world: "garden",
              visit,
              state: params.state,
              code,
              ...overrides,
            }),
          { headers: { cookie } },
        );
      async function land() {
        const response = await arrive();
        assert.equal(response.status, 303);
        const cookie = response.headers.getSetCookie()[1].split(";")[0];
        const session = (action, generation) =>
          post("session", { action, generation, visit }, { origin, cookie });
        return { cookie, session };
      }
      return { prepare, arrive, land, returnVerifier, proof };
    },
  };
}

test("registry requires canonical distinct HTTPS hosts, labels, keys and explicit admission flags", () => {
  const { env, route, origin } = setup();
  assert.equal(registry(env).routes.size, 1);
  for (const changes of [
    { origin },
    { origin: "https://attacker.example/path" },
    { origin: "https://user@home.example" },
    { origin: "http://localhost" },
    { origin: "https://example.org/" },
    { label: "<img>" },
    { label: "test\u202e" },
    { world: "a/b" },
    { world: "Garden" },
    { admit: 1 },
    { callback: "https://unlisted.example" },
  ]) {
    assert.throws(() =>
      registry({
        ...env,
        XWIB_ROUTES: JSON.stringify([{ ...route, ...changes }]),
      }),
    );
  }
  assert.throws(() => registry({ ...env, XWIB_SECRETS: '{"garden":"x"}' }));
  const copy = { ...route, world: "copy", origin: "https://copy.example" };
  const secrets = JSON.parse(env.XWIB_SECRETS);
  assert.throws(() =>
    registry({
      ...env,
      XWIB_ROUTES: JSON.stringify([route, copy]),
      XWIB_SECRETS: JSON.stringify({ ...secrets, copy: secrets.garden }),
    }),
  );
});

test("disabled edge does not expose a SPA fallback, forward unrelated credentials or trust return URLs", async () => {
  const { fetch, origin } = setup();
  for (const path of [
    "/world/portal",
    "/xwib/start",
    "/xwib/v1/status",
    "/.well-known/xwib-world.json",
  ]) {
    assert.equal(
      (await edge.fetch(new Request(origin + path), {})).status,
      404,
    );
  }
  const sent = [];
  const env = {
    XWIB: {
      fetch: async (request) => {
        sent.push(request);
        return new Response(null);
      },
    },
  };
  const state = random(),
    visit = random();
  const init = "__Host-xwib-init-" + state + "=proof";
  const session = "__Host-xwib-" + visit + "=session";
  const unrelated = "__Host-xwib-init-" + random() + "=other";
  for (const path of [
    "/xwib/start",
    "/xwib/arrive?state=" + state,
    "/xwib/v1/session",
    "/xwib/v1/prepare",
  ]) {
    await edge.fetch(
      new Request(origin + path, {
        headers: {
          cookie: ["session=private", init, session, unrelated].join("; "),
          authorization: "Bearer token",
          "x-user": "private",
        },
      }),
      env,
    );
  }
  assert.deepEqual(
    sent.map((r) => r.headers.get("cookie")),
    [init + "; " + unrelated, init, session, null],
  );
  assert.deepEqual(
    sent.map((r) => r.headers.get("authorization")),
    [null, null, null, "Bearer token"],
  );
  assert.ok(sent.every((r) => !r.headers.has("x-user")));
  for (const path of [
    "/xwib/start?world=garden&world=bad",
    "/xwib/start?world=garden&next=https://unknown.example",
    "/xwib/start?world=constructor",
    "/xwib/arrive?world=garden",
    "/xwib/v1/status",
  ]) {
    const response = await fetch(path);
    assert.ok(response.status >= 400);
    assert.equal(response.headers.get("location"), null);
  }
  const info = await fetch("/.well-known/xwib-world.json");
  assert.ok(!JSON.stringify(await info.json()).includes("garden"));
});

test("rejects malformed, oversized, cross-origin and ambiguous backchannel requests", async () => {
  const { auth, visit, origin, post, records } = setup();
  const input = { world: "garden", visit };
  for (const headers of [
    {},
    { ...auth, origin },
    { ...auth, "content-type": "text/plain" },
    { authorization: "Bearer " + random() },
  ]) {
    assert.ok((await post("abort", input, headers)).status >= 400);
  }
  for (const body of [
    "null",
    "{",
    "{}",
    { ...input, scope: "wallet" },
    { ...input, visit: [visit] },
    '{"world":"garden","world":"garden","visit":"' + visit + '"}',
    JSON.stringify(input) + " ".repeat(4096),
  ]) {
    assert.ok((await post("abort", body, auth)).status >= 400);
  }
  assert.equal(records.size, 0);
});

test("code, state and originating browser must match; browser alone cannot manufacture a grant", async () => {
  const h = setup(),
    g = await h.begin();
  assert.equal((await g.arrive("")).status, 403);
  for (const patch of [{ state: random() }, { code: random() }])
    assert.equal((await g.arrive(g.proof, patch)).status, 403);
  const { cookie } = await g.land();
  const body = { visit: h.visit, action: "activate", generation: 0 };
  for (const headers of [
    { cookie },
    { origin: h.origin },
    { origin: "https://other.example", cookie },
    { origin: h.origin, cookie: cookie + "; " + cookie },
  ]) {
    assert.equal((await h.post("session", body, headers)).status, 403);
  }
  for (const patch of [
    { action: "prepare" },
    { action: "redeem" },
    { generation: -1 },
    { returnUrl: "https://other.example/" },
  ]) {
    assert.equal(
      (
        await h.post(
          "session",
          { ...body, ...patch },
          { origin: h.origin, cookie },
        )
      ).status,
      400,
    );
  }
  assert.equal((await (await h.partner("status")).json()).phase, "prepared");
});

test("a missing prepare can be cancelled before its delayed delivery", async () => {
  const h = setup();
  const abort = await h.partner("abort");
  assert.equal((await abort.json()).phase, "aborted");
  assert.equal(
    (
      await h.partner("prepare", {
        state: random(),
        challenge: random(),
        returnChallenge: random(),
        codeHash: random(),
      })
    ).status,
    409,
  );
  assert.equal((await (await h.partner("status")).json()).phase, "aborted");
});

test("pause one world while existing visitors can still go home", async () => {
  const h = setup(),
    { land } = await h.begin();
  const { session } = await land();
  const config = (admit) => {
    h.env.XWIB_ROUTES = JSON.stringify([{ ...h.route, admit }]);
  };
  config(false);
  assert.equal((await h.fetch("/xwib/start?world=garden")).status, 403);
  assert.equal((await session("activate", 0)).status, 403);
  config(true);
  assert.equal((await session("activate", 0)).status, 200);
  config(false);
  assert.equal((await (await session("leave", 1)).json()).phase, "returning");
  h.env.XWIB_ROUTES = JSON.stringify([
    { ...h.route, origin: "https://other.example" },
  ]);
  assert.equal((await session("status")).status, 404);
});

test("abandoned entry and exit leases resolve centrally and late packets stay fenced", async () => {
  const h = setup(),
    g = await h.begin();
  const { session } = await g.land();
  h.advance(PREPARE_MS);
  assert.equal((await session("activate", 0)).status, 409);
  assert.equal((await (await h.partner("status")).json()).phase, "aborted");
  const h2 = setup(),
    second = await h2.begin(),
    visit = await second.land();
  await visit.session("activate", 0);
  const result = await (await visit.session("leave", 1)).json();
  h2.advance(RETURN_MS);
  const stale = new URL(result.returnUrl).searchParams.get("code");
  assert.equal(
    (
      await h2.partner("redeem", {
        code: stale,
        returnVerifier: second.returnVerifier,
      })
    ).status,
    409,
  );
  assert.equal((await visit.session("leave", 1)).status, 409);
  const resumed = await (await visit.session("status")).json();
  assert.equal(resumed.phase, "active");
  assert.equal(resumed.generation, 2);
  h2.advance(VISIT_MS);
  const end = await (await h2.partner("status")).json();
  assert.equal(end.phase, "returned");
  assert.equal((await visit.session("leave", 2)).status, 409);
});

test("preview alone serves only the exact unregistered route with no cookies or upstream callbacks", async () => {
  const { origin } = setup();
  const env = {
    XWIB_PREVIEW: "1",
    ASSETS: {
      fetch: async (request) => {
        assert.equal(request.url, origin + "/");
        assert.equal(request.headers.get("cookie"), null);
        return new Response("<html></html>");
      },
    },
  };
  const fetch = (path) =>
    edge.fetch(
      new Request(origin + path, { headers: { cookie: "account=private" } }),
      env,
    );
  for (const path of [
    "/world/portal",
    "/world/portal?mode=preview&target=https://other.example",
    "/xwib/start?world=garden",
    "/.well-known/xwib-world.json",
  ]) {
    assert.equal((await fetch(path)).status, 404);
  }
  const response = await fetch("/world/portal?mode=preview");
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const scrub = await fetch("/xwib/arrive?code=random");
  assert.equal(scrub.headers.get("location"), "/world/portal");
});

test("independent launches for the same world survive out-of-order callbacks", async () => {
  const h = setup(),
    second = setup();
  const a = await h.begin(),
    b = await second.begin();
  assert.notEqual(a.proof.split("=")[0], b.proof.split("=")[0]);
  const jar = [b.proof, a.proof].join("; ");
  assert.equal((await b.arrive(jar)).status, 303);
  assert.equal((await a.arrive(jar)).status, 303);
  const pending = Array.from(
    { length: 8 },
    () => "__Host-xwib-init-" + random() + "=proof",
  );
  const full = await h.fetch("/xwib/start?world=garden", {
    headers: { cookie: pending.join("; ") },
  });
  assert.equal(full.status, 429);
  assert.equal(full.headers.get("set-cookie"), null);
});

test("a lost arrival redirect can only redeliver the original pending grant", async () => {
  const h = setup(),
    g = await h.begin();
  const first = await g.arrive();
  h.advance(5000);
  const retry = await g.arrive();
  assert.equal(retry.status, 303);
  assert.deepEqual(retry.headers.getSetCookie(), first.headers.getSetCookie());
  assert.equal((await g.arrive(g.proof, { code: random() })).status, 403);
  assert.equal((await g.arrive(g.proof.slice(0, -43) + random())).status, 403);
  const { cookie, session } = await g.land();
  assert.equal((await g.arrive(cookie)).status, 303);
  assert.equal(
    (await (await session("status")).json()).remainingMs,
    PREPARE_MS - 5000,
  );
  assert.equal(
    (await (await session("activate", 0)).json()).remainingMs,
    VISIT_MS,
  );
  assert.equal((await g.arrive()).status, 409);
  assert.equal(
    (await (await session("leave", 1)).json()).remainingMs,
    RETURN_MS,
  );
  h.advance(VISIT_MS);
  assert.equal((await (await session("status")).json()).remainingMs, 0);

  const other = setup(),
    expired = await other.begin();
  await expired.arrive();
  other.advance(PREPARE_MS);
  assert.equal((await expired.arrive()).status, 409);
});

test("an operator can stage the first closed world before assigning credentials", async () => {
  const { env, route, fetch } = setup();
  env.XWIB_ROUTES = JSON.stringify([{ ...route, admit: false }]);
  env.XWIB_SECRETS = "{}";
  assert.equal((await fetch("/xwib/start?world=garden")).status, 403);
  assert.equal((await fetch("/.well-known/xwib-world.json")).status, 200);
});

test("worker network canonicalizes zero-padded IPv6 /64 prefixes and keeps IPv4-mapped clients distinct", async () => {
  const { network } = await import("../worker.mjs");
  assert.equal(network(""), "unknown");
  assert.equal(network(null), "unknown");
  assert.equal(network("198.51.100.7"), "198.51.100.7");
  assert.equal(network("2001:db8::1"), "2001:db8:0:0");
  assert.equal(network("2001:0db8:0000:0000:abcd:0001:0002:0003"), "2001:db8:0:0");
  assert.equal(network("[2001:0DB8:0001:0002::9]%eth0"), "2001:db8:1:2");
  assert.equal(network("::ffff:198.51.100.7"), "198.51.100.7");
  assert.equal(network("0:0:0:0:0:ffff:198.51.100.7"), "198.51.100.7");
  assert.equal(network("::ffff:c633:6407"), "198.51.100.7");
  assert.notEqual(network("::ffff:198.51.100.7"), network("::ffff:203.0.113.9"));
  assert.equal(network("2001:db8::1::2"), "unknown");
  assert.equal(network("::ffff:999.1.2.3"), "unknown");
});

test("registry supports IPv6 loopback in local mode and rejects non-URL or missing config cleanly", () => {
  const { env, route } = setup();
  const localRegistry = registry(
    {
      ...env,
      XWIB_ORIGIN: "http://[::1]:8787",
      XWIB_ROUTES: JSON.stringify([{ ...route, origin: "http://[::1]:8788" }]),
    },
    true,
  );
  assert.equal(localRegistry.routes.get("garden").origin, "http://[::1]:8788");
  assert.throws(() => registry({ ...env, XWIB_ORIGIN: "http://[::1]:8787" }, false), /Invalid portal configuration/);
  assert.throws(() => registry({ ...env, XWIB_ORIGIN: "not-a-url" }), /Invalid portal configuration/);
  assert.throws(() => registry({ ...env, XWIB_ROUTES: undefined }), /Invalid portal configuration/);
});
