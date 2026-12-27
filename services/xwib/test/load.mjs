// Exercise the actual broker and SQLite scheduler. Local concurrency is not
// WAN latency or user-visible performance. No remote target option exists.
import { strict as assert } from "node:assert";
import { startRuntime, fixtures } from "./runtime.mjs";
import { random, digest } from "../broker.mjs";

const { origin, worlds, secrets, env } = fixtures();
const runtime = await startRuntime(env);
const count = 100;
const begun = performance.now();

async function visitOnce(i) {
  const { world, origin: destination } = worlds[i % worlds.length];
  const visit = random(),
    code = random(),
    returnVerifier = random();
  const get = (path, cookie) =>
    runtime.fetch(new Request(origin + path, { headers: cookie ? { cookie } : {} }));
  const post = async (action, data, headers) => {
    const response = await runtime.fetch(
      new Request(origin + "/xwib/v1/" + action, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ visit, ...data }),
      }),
    );
    assert.equal(response.status, 200, action + " at visit " + i);
    return response.json();
  };
  const partner = (action, fields) =>
    post(action, { world, ...fields }, { authorization: "Bearer " + secrets[world] });
  const start = await get("/xwib/start?world=" + world);
  const { challenge, state } = Object.fromEntries(new URL(start.headers.get("location")).searchParams);
  const args = {
    challenge,
    state,
    codeHash: await digest(code),
    returnChallenge: await digest(returnVerifier),
  };
  await partner("prepare", args);
  if (i % 4 === 0) assert.equal((await partner("prepare", args)).generation, 0);
  const result = await get(
    "/xwib/arrive?" + new URLSearchParams({ world, visit, state, code }),
    start.headers.get("set-cookie").split(";")[0],
  );
  assert.equal(result.status, 303);
  const cookie = result.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-xwib-" + visit + "="))
    .split(";")[0];
  const session = (action, generation) => post("session", { action, generation }, { origin, cookie });
  await session("activate", 0);
  // Deliberately discard replies and reconcile on both sides.
  assert.equal((await partner("status")).phase, "active");
  await session("leave", 1);
  const returning = await session("status");
  const home = new URL(returning.returnUrl);
  assert.equal(home.origin, destination);
  assert.equal(home.searchParams.get("visit"), visit);
  const redemption = { code: home.searchParams.get("code"), returnVerifier };
  await partner("redeem", redemption);
  if (i % 5 === 0) await partner("redeem", redemption);
  const final = await partner("status");
  assert.equal(final.phase, "returned");
  assert.equal(final.generation, 2);
  assert.equal(final.returnUrl, undefined);
}

try {
  const outcomes = await Promise.allSettled(Array.from({ length: count }, (_, i) => visitOnce(i)));
  const failures = outcomes.filter((r) => r.status === "rejected");
  console.log(
    JSON.stringify({
      concurrent: count,
      returned: count - failures.length,
      failed: failures.length,
      elapsedMs: Math.round(performance.now() - begun),
    }),
  );
  if (failures.length) throw failures[0].reason;
} finally {
  await runtime.close();
}
