import test from "node:test";
import assert from "node:assert/strict";
import { startRuntime, fixtures } from "./runtime.mjs";
import { digest, random } from "../broker.mjs";
import edge from "./edge.mjs";

test("real edge and SQLite Durable Object admit once, survive restart, fence stale writes and return once", async (t) => {
  const {
    origin,
    worlds: [world],
    secrets,
    env,
  } = fixtures();
  const service = await startRuntime(env);
  t.after(() => service.close());
  const dispatch = (path, init) => edge.fetch(new Request(origin + path, init), { XWIB: service });
  const visit = random(),
    code = random(),
    returnVerifier = random();
  const entry = await dispatch("/xwib/start?world=garden");
  assert.equal(entry.status, 303);
  const init = entry.headers.get("set-cookie");
  assert.match(init, /^__Host-xwib-init-[a-zA-Z0-9_-]{43}=.*HttpOnly; SameSite=Lax; Secure/);
  const other = await dispatch("/xwib/start?world=island");
  const islandCookie = other.headers.get("set-cookie").split(";")[0];
  assert.match(islandCookie, /^__Host-xwib-init-[a-zA-Z0-9_-]{43}=/);
  const { state, challenge } = Object.fromEntries(new URL(entry.headers.get("location")).searchParams);
  const api = (op, data = {}) =>
    dispatch("/xwib/v1/" + op, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + secrets.garden },
      body: JSON.stringify({ visit, world: world.world, ...data }),
    });
  const prepare = {
    state,
    challenge,
    codeHash: await digest(code),
    returnChallenge: await digest(returnVerifier),
  };
  const first = await api("prepare", prepare);
  assert.equal(first.status, 200);
  const prepared = await first.json();
  assert.equal(prepared.phase, "prepared");
  assert.deepEqual(await (await api("prepare", prepare)).json(), prepared);
  assert.equal((await api("prepare", { ...prepare, challenge: random() })).status, 409);
  const arrive = () =>
    dispatch("/xwib/arrive?" + new URLSearchParams({ world: "garden", state, visit, code }), {
      headers: { cookie: islandCookie + "; " + init.split(";")[0] },
    });
  const responses = await Promise.all([arrive(), arrive()]);
  assert.deepEqual(
    responses.map((r) => r.status),
    [303, 303],
  );
  const [landing, retry] = responses;
  assert.deepEqual(retry.headers.getSetCookie(), landing.headers.getSetCookie());
  assert.equal(retry.headers.get("location"), landing.headers.get("location"));
  assert.equal(landing.headers.get("location"), origin + "/world/portal?visit=" + visit);
  const cookie = landing.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-xwib-" + visit + "="))
    .split(";")[0];
  const session = (action, generation) =>
    dispatch("/xwib/v1/session", {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ visit, action, generation }),
    });
  const clash = await Promise.all([session("activate", 0), session("activate", 0)]);
  assert.deepEqual(clash.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await api("abort")).status, 409);
  await service.restart();
  assert.equal((await (await session("status")).json()).phase, "active");
  await session("leave", 1); // response lost
  const pending = await (await session("status")).json();
  assert.equal(pending.phase, "returning");
  assert.equal((await (await api("status")).json()).returnUrl, undefined);
  const dest = new URL(pending.returnUrl);
  assert.equal(dest.origin, world.origin);
  const redeem = { code: dest.searchParams.get("code"), returnVerifier };
  assert.equal((await api("redeem", { ...redeem, returnVerifier: random() })).status, 403);
  const answers = await Promise.all([api("redeem", redeem), api("redeem", redeem)]);
  for (const answer of answers) {
    const outcome = await answer.json();
    assert.equal(outcome.phase, "returned");
    assert.equal(outcome.generation, 2);
    assert.equal(outcome.returnUrl, undefined);
  }
  assert.equal((await session("leave", 1)).status, 409);
  assert.equal((await (await session("status")).json()).phase, "returned");
});
