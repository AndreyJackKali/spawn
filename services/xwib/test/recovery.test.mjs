import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { startRuntime, fixtures } from "./runtime.mjs";
import { createPartner, createSqliteStore } from "../partner/index.mjs";
import edge from "./edge.mjs";

function portalCookie(response, name) {
  const entry = response.headers.getSetCookie().find((c) => c.startsWith("__Host-xwib-" + name + "="));
  assert.ok(entry, "expected portal cookie");
  return entry.split(";")[0];
}

test("the real partner rejects delayed input after return and abort, even with dropped replies", async (t) => {
  const {
    origin,
    worlds: [garden],
    secrets,
    env,
  } = fixtures();
  const worker = await startRuntime(env);
  const db = new DatabaseSync(":memory:");
  t.after(async () => {
    db.close();
    await worker.close();
  });
  const spawn = (url, init) => edge.fetch(new Request(new URL(url, origin), init), { XWIB: worker });
  const lost = new Set(["prepare", "redeem"]);
  const adapter = () =>
    createPartner({
      ...garden,
      spawnOrigin: origin,
      secret: secrets.garden,
      store: createSqliteStore(db),
      fetch: async (url, init) => {
        const reply = await spawn(url, init);
        if (reply.ok && lost.delete(new URL(url).pathname.split("/").pop())) throw Error("lost reply");
        return reply;
      },
    });
  let partner = adapter();
  const start = await spawn("/xwib/start?world=garden");
  const consent = await partner.fetch(new Request(start.headers.get("location")));
  const cookie = portalCookie(consent, "partner-garden");
  const participant = new Request(garden.origin, { headers: { cookie } });
  const write = (epoch, checkpoint) => partner.updateGuest(participant, epoch, () => ({ checkpoint }));
  const { writeEpoch } = await partner.readGuest(participant);
  assert.equal(await write(writeEpoch, "ridge"), true);
  async function submit(form, action) {
    const [, nonce] = (await form.text()).match(/name="nonce" value="([a-zA-Z0-9_-]{43})"/);
    return partner.fetch(
      new Request(garden.origin + "/xwib/action", {
        method: "POST",
        headers: { origin: garden.origin, cookie },
        body: new URLSearchParams({ nonce, action }),
      }),
    );
  }
  const interrupted = await submit(consent, "confirm");
  assert.equal(interrupted.status, 503);
  assert.equal(await write(writeEpoch, "cliff"), false);
  partner = adapter(); // Reopen the same database with fresh handler state.
  const retry = await submit(interrupted, "retry");
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const proof = portalCookie(start, "init-" + state);
  const arrive = (response) => spawn(response.headers.get("location"), { headers: { cookie: proof } });
  // SPAWN committed arrival but the browser lost the redirect and its session cookie.
  assert.equal((await arrive(retry)).status, 303);
  const resume = await partner.fetch(new Request(garden.origin + "/xwib/resume", { headers: { cookie } }));
  assert.match(await resume.clone().text(), /value="retry"/);
  const redelivery = await submit(resume, "retry");
  assert.equal(redelivery.headers.get("location"), retry.headers.get("location"));
  const arrival = await arrive(redelivery);
  assert.equal(arrival.status, 303);
  const visit = new URL(arrival.headers.get("location")).searchParams.get("visit");
  const session = portalCookie(arrival, visit);
  const action = async (action, generation) =>
    (
      await spawn("/xwib/v1/session", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: session, origin },
        body: JSON.stringify({ visit, action, generation }),
      })
    ).json();
  assert.equal((await action("activate", 0)).phase, "active");
  assert.equal(await write(writeEpoch, "cliff"), false);
  const leaving = await action("leave", 1);
  const callback = await partner.fetch(new Request(leaving.returnUrl, { headers: { cookie } }));
  assert.equal(callback.headers.get("location"), "/xwib/resume");
  assert.equal(lost.size, 0);
  assert.equal(await write(writeEpoch, "cliff"), false);
  assert.equal((await action("status")).phase, "returned");
  await partner.fetch(new Request(garden.origin + "/xwib/resume", { headers: { cookie } }));
  assert.equal(await write(writeEpoch, "cliff"), false);
  const returned = await partner.readGuest(participant);
  assert.equal(returned.phase, "returned");
  assert.equal(returned.writable, true);
  assert.deepEqual(returned.data, { checkpoint: "ridge" });
  assert.notEqual(returned.writeEpoch, writeEpoch);
  assert.equal(await write(returned.writeEpoch, "finish"), true);

  lost.add("prepare");
  const nextStart = await spawn("/xwib/start?world=garden");
  const nextConsent = await partner.fetch(new Request(nextStart.headers.get("location"), { headers: { cookie } }));
  assert.equal((await partner.readGuest(participant)).writeEpoch, returned.writeEpoch);
  const interruptedAgain = await submit(nextConsent, "confirm");
  assert.equal(interruptedAgain.status, 503);
  assert.equal(lost.size, 0);
  assert.equal((await submit(interruptedAgain, "abort")).headers.get("location"), "/");
  partner = adapter();
  assert.equal(await write(returned.writeEpoch, "late"), false);
  const aborted = await partner.readGuest(participant);
  assert.equal(aborted.phase, "aborted");
  assert.deepEqual(aborted.data, { checkpoint: "finish" });
  assert.notEqual(aborted.writeEpoch, returned.writeEpoch);
  assert.equal(await write(aborted.writeEpoch, "home"), true);
});
