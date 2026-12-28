import test from "node:test";
import assert from "node:assert/strict";
import { createBroker, digest, random } from "../broker.mjs";
import { keyName, registry } from "../registry.mjs";
import { transition } from "../visit.mjs";

const origin = "https://spawn.example";
const garden = { world: "garden", origin: "https://garden.example", label: "Garden", admit: true };
const lake = { world: "lake", origin: "https://lake.example", label: "Lake", admit: false };
const first = { garden: random() };
const both = { ...first, lake: random() };
const env = (routes, secrets) => ({
  XWIB_ORIGIN: origin,
  XWIB_ROUTES: JSON.stringify(routes),
  XWIB_SECRETS: JSON.stringify(secrets),
});

for (const [stage, routes, secrets] of [
  ["credential first", [garden], both],
  ["closed route first", [garden, lake], first],
  ["paired but closed", [garden, lake], both],
  ["admitting", [garden, { ...lake, admit: true }], both],
]) {
  test(`existing visits can check status and return while adding a world (${stage})`, async () => {
    const visit = random();
    const proof = ["garden", random(), random()].join(".");
    const returnVerifier = random();
    const active = {
      visit,
      world: garden.world,
      origin: garden.origin,
      phase: "active",
      generation: 1,
      arrived: true,
      challenge: await digest(proof),
      returnChallenge: await digest(returnVerifier),
      deadline: 100_000,
      expiresAt: 100_000,
    };
    const records = new Map([[garden.world, active]]);
    const broker = createBroker(env(routes, secrets), (command) => {
      const result = transition(records.get(command.world), command, 1000);
      if (result.record) records.set(command.world, result.record);
      return result;
    });
    const post = (action, fields, headers) =>
      broker(
        new Request(origin + "/xwib/v1/" + action, {
          method: "POST",
          body: JSON.stringify({ visit, ...fields }),
          headers: { "content-type": "application/json", ...headers },
        }),
      );
    const auth = { authorization: "Bearer " + first.garden };
    const start = await broker(new Request(origin + "/xwib/start?world=lake"));
    assert.equal(start.status, routes[1]?.admit ? 303 : 403);
    assert.equal((await post("status", { world: "lake" }, auth)).status, 401);
    const staged = { authorization: "Bearer " + both.lake };
    assert.equal((await post("status", { world: "garden" }, staged)).status, 401);
    const prepare = await post(
      "prepare",
      {
        world: "lake",
        state: random(),
        challenge: random(),
        codeHash: random(),
        returnChallenge: random(),
      },
      staged,
    );
    assert.equal(prepare.status, !routes[1] || !secrets.lake ? 401 : routes[1].admit ? 200 : 403);

    const status = () => post("status", { world: "garden" }, auth).then((r) => r.json());
    assert.equal((await status()).phase, "active");
    const leave = await post(
      "session",
      { action: "leave", generation: 1 },
      {
        origin,
        cookie: "__Host-xwib-" + visit + "=" + proof,
      },
    );
    assert.equal(leave.status, 200);
    const code = new URL((await leave.json()).returnUrl).searchParams.get("code");
    assert.equal((await status()).phase, "returning");
    const redeem = await post("redeem", { world: "garden", code, returnVerifier }, auth);
    assert.equal((await redeem.json()).phase, "returned");
    assert.equal((await status()).phase, "returned");
  });
}

test("staged rows reserve their slug and canonical origin and cannot admit without credentials", () => {
  assert.deepEqual([...registry(env([garden, lake], first)).routes.keys()], ["garden"]);
  assert.deepEqual([...registry(env([garden, { ...lake, admit: true }], first)).routes.keys()], ["garden"]);
  for (const row of [
    { ...lake, origin },
    { ...lake, origin: garden.origin },
    { ...lake, origin: "http://lake.example" },
    { ...lake, origin: "https://lake.example/a" },
  ])
    assert.throws(() => registry(env([garden, row], first)));
  for (const row of [
    { ...lake, world: "stream" },
    { ...lake, origin: "https://stream.example" },
  ])
    assert.throws(() => registry(env([garden, lake, row], first)));
  assert.equal(registry(env([{ ...lake, world: "constructor", admit: true }], first)).routes.size, 0);
  const config = env([garden], first);
  config.XWIB_ROUTES = config.XWIB_ROUTES.replace('"admit":true', '"admit":false,"admit":true');
  assert.throws(() => registry(config));
});

test("staged credentials must be distinct, well formed, bounded and unambiguous", () => {
  const tooMany = Object.fromEntries(Array.from({ length: 513 }, (_, n) => ["lake" + n, random()]));
  for (const invalid of [
    { lake: first.garden },
    { lake: both.lake, stream: both.lake },
    { Lake: both.lake },
    { lake: null },
    { lake: "invalid" },
    tooMany,
  ])
    assert.throws(() => registry(env([garden], { ...first, ...invalid })));
  const config = env([garden], first);
  config.XWIB_SECRETS = `{"garden":"${both.lake}","g\\u0061rden":"${first.garden}"}`;
  assert.throws(() => registry(config));
});

test("one secret per world, so adding or removing a partner never touches another", () => {
  const { XWIB_SECRETS, ...open } = env([garden, { ...lake, admit: true }], first);
  const keys = { XWIB_KEY_GARDEN: first.garden, XWIB_KEY_LAKE: both.lake };
  const read = (extra) => [...registry({ ...open, ...extra }).routes].map(([world, r]) => [world, r.secret, r.admit]);
  const home = ["garden", first.garden, true];
  assert.deepEqual(read(keys), [home, ["lake", both.lake, true]]);
  assert.equal(keyName("north-garden-2"), "XWIB_KEY_NORTH_GARDEN_2");
  // A missing, mistyped or misnamed key closes that world alone.
  for (const wrong of [
    { XWIB_KEY_LAKE: undefined },
    { XWIB_KEY_LAKE: both.lake + "\n" },
    { XWIB_KEY_LAKE: "" },
    { XWIB_KEY_LAKE: undefined, XWIB_KEY_lake: both.lake },
    { XWIB_KEY_LAKE: undefined, "XWIB_KEY_LAKE-": both.lake },
  ])
    assert.deepEqual(read({ ...keys, ...wrong }), [home]);
  // A shared key admits nobody new, and guests already away can still return.
  assert.deepEqual(read({ ...keys, XWIB_KEY_LAKE: first.garden }).map((r) => r[2]), [false, false]);
  // Moving off the older JSON object: a world's own key wins and never falls back.
  const own = random();
  assert.deepEqual(read({ XWIB_SECRETS, XWIB_KEY_LAKE: both.lake }), [home, ["lake", both.lake, true]]);
  assert.deepEqual(read({ XWIB_SECRETS, XWIB_KEY_GARDEN: own }), [["garden", own, true]]);
  assert.deepEqual(read({ XWIB_SECRETS, XWIB_KEY_GARDEN: "typo" }), []);
  // Nothing configured is a valid, closed service.
  assert.equal(registry({ XWIB_ORIGIN: open.XWIB_ORIGIN, XWIB_ROUTES: "[]" }).routes.size, 0);
});
