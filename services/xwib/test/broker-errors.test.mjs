import test from "node:test";
import assert from "node:assert/strict";
import { createBroker, random } from "../broker.mjs";

const origin = "https://spawn.example";
const secret = random();
const route = { world: "garden", origin: "https://garden.example", label: "Garden", admit: true };
const env = {
  XWIB_ORIGIN: origin,
  XWIB_ROUTES: JSON.stringify([route]),
  XWIB_KEY_GARDEN: secret,
};
const visit = random();
const valid = JSON.stringify({ world: route.world, visit });
function status(body = valid, headers = {}) {
  return new Request(origin + "/xwib/v1/status", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + secret, ...headers },
    body,
  });
}

test("transaction transport failures are service outages on the server API", async () => {
  const broker = createBroker(env, async () => { throw new TypeError("fetch failed"); });
  const response = await broker(status());
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "portal_unavailable" });
});

test("an unreadable transaction reply on arrival is a service outage", async () => {
  const broker = createBroker(env, async () => { throw new SyntaxError("bad reply"); });
  const state = random();
  const query = new URLSearchParams({ world: route.world, visit, state, code: random() });
  const cookie = "__Host-xwib-init-" + state + "=garden." + state + "." + random();
  const response = await broker(new Request(origin + "/xwib/arrive?" + query, { headers: { cookie } }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "portal_unavailable" });
});

test("a malformed query or JSON envelope is a client error", async () => {
  const broker = createBroker(env, async () => ({ status: 200, body: {} }));
  const start = await broker(new Request(origin + "/xwib/start"));
  assert.equal(start.status, 400);
  assert.equal(start.headers.get("x-xwib-error"), "invalid_request");
  for (const body of ["{", new Uint8Array([0xff]), "null", "[]", "123", "true", '""']) {
    const response = await broker(status(body));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_request" }, String(body));
  }
  assert.deepEqual(await (await broker(status("{}"))).json(), { error: "invalid_visit" });
});

test("invalid Content-Length values are rejected before a transaction", async () => {
  let calls = 0;
  const broker = createBroker(env, async () => {
    calls++;
    return { status: 200, body: {} };
  });
  for (const length of ["-1", "NaN", "1.5", "1e2", "", "2049"]) {
    const response = await broker(status(valid, { "content-length": length }));
    assert.equal(response.status, 400, length);
    assert.deepEqual(await response.json(), { error: "invalid_request" });
  }
  assert.equal(calls, 0);
  assert.equal((await broker(status(valid, { "content-length": String(valid.length) }))).status, 200);
});
