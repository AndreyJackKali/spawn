// A whole visit there and back between the real visit service and a stand-in
// partner that runs the code printed in the partner guide.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { random } from "../broker.mjs";
import edge from "./edge.mjs";
import { installKit, startNode, startWorker } from "./kit.mjs";
import { startRuntime, shorten } from "./runtime.mjs";
import { createVisitor } from "./visitor.mjs";

const spawn = "https://spawnbackrooms.com";
const world = "https://north.example";
const route = { world: "north-garden", label: "North Garden", origin: world, admit: true };
const short = shorten({ broker: [["VISIT_MS = 30 * 60_000", "VISIT_MS = 1_500"]] });
const page = new Response("<h1>Room 002</h1>");
const assets = { fetch: async () => page.clone() };

// The local rate limiter starts every count again at the full minute. A test
// that counts requests needs to stay inside one.
async function withinOneMinute() {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000) await wait(left + 50);
}

let kit;
before(async () => (kit = await installKit()));
after(() => kit.remove());

async function rehearse(t, start, { routes = [route], keys = {}, plugins, partner = {}, limits } = {}) {
  const secret = random();
  const env = { XWIB_ORIGIN: spawn, XWIB_ROUTES: JSON.stringify(routes), XWIB_KEY_NORTH_GARDEN: secret, ...keys };
  const service = await startRuntime(env, { plugins, limits });
  t.after(() => service.close());
  const site = (request) => edge.fetch(request, { XWIB: service, ASSETS: assets });
  // "request" loses it on the way there, "reply" loses the answer.
  const lose = new Map();
  const calls = [];
  const reach = async (request) => {
    const op = new URL(request.url).pathname.split("/").pop();
    calls.push(op);
    assert.match(request.headers.get("user-agent") ?? "", /^xwib-partner\//);
    const how = lose.get(op);
    lose.delete(op);
    if (how === "request") throw Error("connection lost");
    // The local runtimes each bring their own Request class.
    const { method, headers } = request;
    const reply = await site(new Request(request.url, { method, headers: [...headers], body: await request.text() }));
    if (how === "reply") throw Error("connection lost");
    return reply;
  };
  const home = await start(kit, { secret, reach, ...partner });
  t.after(() => home.close());
  const arrive = () =>
    createVisitor({
      [spawn]: (url, init) => site(new Request(url, init)),
      [world]: (url, init) => home.fetch(url, init),
    });
  const visitor = arrive();
  const begin = (who = visitor) => who.open(spawn + "/xwib/start?world=north-garden");
  return { visitor, arrive, home, lose, calls, begin };
}

for (const [host, start] of [["Workers", startWorker], ["Node", startNode]]) {
  test(host + ": there and back, once", async (t) => {
    const { visitor, begin, calls } = await rehearse(t, start);
    const consent = await begin();
    assert.equal(consent.title, "Visit SPAWN?");
    const landed = await consent.press("confirm");
    const room = visitor.room(landed);
    assert.equal((await visitor.open(world + "/xwib/resume")).title, "Ready to enter");
    assert.equal((await room("activate", 0)).phase, "active");
    assert.equal((await visitor.open(world + "/xwib/resume")).title, "Guest in SPAWN");
    const leaving = await room("leave", 1);
    const back = await visitor.open(leaving.returnUrl);
    assert.equal(back.url, world + "/");
    assert.equal((await room("status")).phase, "returned");
    // The same return link again, a second Return press and a used form.
    const again = await visitor.open(leaving.returnUrl);
    assert.ok(again.trail.every((url, i) => !i || !url.includes("code=")), "the code stays out of the address bar");
    assert.equal((await room("leave", 1)).status, 409);
    assert.equal((await consent.press("confirm")).status, 409);
    assert.equal(calls.filter((op) => op === "prepare").length, 1);
    assert.equal(calls.filter((op) => op === "redeem").length, 1);
    // A second visit starts clean.
    const next = await (await begin()).press("confirm");
    assert.notEqual(next.url, landed.url);
    assert.equal((await visitor.room(next)("cancel", 0)).phase, "aborted");
    assert.equal((await visitor.open(world + "/xwib/resume")).url, world + "/");
  });

  test(host + ": a connection lost at any step still brings the guest home", async (t) => {
    const { visitor, begin, lose } = await rehearse(t, start);
    for (const how of ["request", "reply"]) {
      lose.set("prepare", how);
      const paused = await (await begin()).press("confirm");
      assert.equal(paused.title, "Visit unconfirmed");
      const landed = await paused.press("retry");
      const room = visitor.room(landed);
      assert.equal((await room("activate", 0)).phase, "active");
      const { returnUrl } = await room("leave", 1);
      lose.set("redeem", how);
      const unsure = await visitor.open(returnUrl);
      if (how === "reply") assert.equal(unsure.url, world + "/", "status finds the finished return");
      else {
        assert.equal(unsure.title, "Return in progress");
        const [link] = /https:\/\/spawnbackrooms\.com\/world\/portal\?visit=[\w-]{43}/.exec(unsure.text);
        assert.equal((await visitor.open(link)).url, landed.url);
        const pending = await room("status");
        assert.equal((await visitor.open(pending.returnUrl)).url, world + "/");
      }
      assert.equal((await room("status")).phase, "returned");
    }
    lose.set("prepare", "request");
    const paused = await (await begin()).press("confirm");
    lose.set("abort", "reply");
    const retry = await paused.press("abort");
    assert.equal(retry.title, "Visit unconfirmed");
    assert.equal((await visitor.open(world + "/xwib/resume")).url, world + "/", "the cancellation had landed");
  });

  test(host + ": a wrong key or a closed route lets the player carry on", async (t) => {
    const { visitor, begin } = await rehearse(t, start, { partner: { secret: random() } });
    const refused = await (await begin()).press("confirm");
    assert.equal(refused.status, 403);
    assert.equal(refused.title, "SPAWN isn’t open yet");
    assert.equal((await visitor.open(world + "/xwib/resume")).url, world + "/");
  });

  // One player starts and cancels nonstop through the world's own pages. That
  // uses up what the world may start in a minute: here four visits.
  test(host + ": while someone floods a world, nobody else is left paused", async (t) => {
    const { visitor: inside, arrive, begin, lose } = await rehearse(t, start, { limits: { partner: 20 } });
    await withinOneMinute();
    const room = inside.room(await (await begin()).press("confirm"));
    await room("activate", 0);
    const leaver = arrive();
    assert.equal((await (await begin(leaver)).press("confirm")).url.split("?")[0], spawn + "/world/portal");
    const unsure = arrive();
    lose.set("prepare", "reply");
    const lost = await (await begin(unsure)).press("confirm");
    assert.equal(lost.title, "Visit unconfirmed");

    const rude = arrive();
    let last;
    for (let i = 0; i < 6; i++) {
      last = await (await begin(rude)).press("confirm");
      if (last.status === 200) assert.equal((await (await rude.open(world + "/xwib/resume")).press("abort")).url, world + "/");
    }
    assert.equal(last.title, "SPAWN is busy");

    const fresh = arrive();
    const refused = await (await begin(fresh)).press("confirm");
    assert.equal(refused.status, 429);
    assert.equal(refused.title, "SPAWN is busy");
    assert.equal((await fresh.open(world + "/xwib/resume")).url, world + "/", "a new player carries on at home");
    assert.equal((await lost.press("retry")).title, "SPAWN is busy", "so does one whose start was never confirmed");
    assert.equal((await unsure.open(world + "/xwib/resume")).url, world + "/");
    const prepared = await leaver.open(world + "/xwib/resume");
    assert.equal((await prepared.press("abort")).url, world + "/", "a visit that exists can be cancelled");
    assert.equal((await inside.open((await room("leave", 1)).returnUrl)).url, world + "/", "and returned from");
  });
}

test("a closed tab: reopen it, or let the visit run out and be tidied up", async (t) => {
  const { visitor, home, begin } = await rehearse(t, startWorker, {
    plugins: [short],
    partner: { changes: [["MAX_RETRY_MS = 120_000", "MAX_RETRY_MS = 0"]] },
  });
  // Closed after entering, then reopened from the player's own world.
  let room = visitor.room(await (await begin()).press("confirm"));
  await room("activate", 0);
  const waiting = await visitor.open(world + "/xwib/resume");
  assert.equal(waiting.title, "Guest in SPAWN");
  const { generation, returnUrl } = await room("leave", 1);
  assert.equal(generation, 1);
  assert.equal((await visitor.open(returnUrl)).url, world + "/");
  // Closed for good. Nobody presses anything again.
  room = visitor.room(await (await begin()).press("confirm"));
  await room("activate", 0);
  await home.tidy();
  assert.equal((await visitor.open(world + "/xwib/resume")).title, "Guest in SPAWN", "never freed early");
  await wait(1_600);
  await home.tidy();
  const start = await visitor.send(world + "/xwib/authorize?state=" + random() + "&challenge=" + random());
  assert.match(await start.text(), /Visit SPAWN\?/, "the clean-up alone freed the guest");
  assert.equal((await room("status")).phase, "returned");
  assert.equal((await room("activate", 0)).status, 409, "an old tab cannot start again");
});

test("an unapproved world never gets as far as a visit", async (t) => {
  for (const routes of [[], [{ ...route, admit: false }]]) {
    const { visitor, begin, calls } = await rehearse(t, startWorker, { routes });
    const closed = await begin();
    assert.equal(closed.status, 403);
    assert.equal(closed.title, "This portal is closed");
    assert.doesNotMatch(closed.text, /north|href|script/i);
    // Someone builds the partner's own consent address by hand.
    const forged = await visitor.open(world + "/xwib/authorize?state=" + random() + "&challenge=" + random());
    assert.equal((await forged.press("confirm")).title, "SPAWN isn’t open yet");
    assert.deepEqual(calls, ["prepare"]);
    assert.equal((await visitor.open(world + "/xwib/resume")).url, world + "/");
  }
});

test("wrong requests: another browser, a changed code and a borrowed key change nothing", async (t) => {
  const { visitor, begin, home } = await rehearse(t, startWorker);
  const landed = await (await begin()).press("confirm");
  const room = visitor.room(landed);
  const arrival = landed.trail.find((url) => url.includes("/xwib/arrive?"));
  const stranger = createVisitor({ [spawn]: (u, i) => visitor.send(u, i), [world]: (u, i) => home.fetch(u, i) });
  visitor.forget(spawn);
  assert.equal((await visitor.open(arrival)).url, spawn + "/world/portal", "a copied link opens no visit");
  assert.equal((await room("status")).status, 403);
  assert.equal((await stranger.open(world + "/xwib/resume")).status, 403);
  assert.equal((await stranger.open(world + "/xwib/return?visit=" + random() + "&code=" + random())).status, 403);
  // The first browser lost its cookies. Its own world can still cancel.
  const prepared = await visitor.open(world + "/xwib/resume");
  assert.equal((await prepared.press("abort")).url, world + "/");
});

test("a partner server whose clock is a day wrong still completes and recovers visits", async (t) => {
  for (const hours of [-26, 26]) {
    const { visitor, begin, lose } = await rehearse(t, startNode, {
      partner: { preload: `const now = Date.now; Date.now = () => now() + ${hours} * 3600_000;` },
    });
    const room = visitor.room(await (await begin()).press("confirm"));
    await room("activate", 0);
    lose.set("redeem", "reply");
    assert.equal((await visitor.open((await room("leave", 1)).returnUrl)).url, world + "/");
  }
});

test("rate limits stop a flood from one address and leave others alone", async (t) => {
  const secret = random();
  const service = await startRuntime(
    { XWIB_ORIGIN: spawn, XWIB_ROUTES: JSON.stringify([route]), XWIB_KEY_NORTH_GARDEN: secret },
    { limits: { visitor: 3, partner: 12 } },
  );
  t.after(() => service.close());
  await withinOneMinute();
  const from = (address, path = "/xwib/start?world=north-garden", init = {}) =>
    edge.fetch(
      new Request(spawn + path, {
        ...init,
        // A caller cannot choose the address that is counted.
        headers: { "cf-connecting-ip": address, "x-xwib-client": random(), ...init.headers },
      }),
      { XWIB: service },
    );
  for (let i = 0; i < 3; i++) assert.equal((await from("2001:db8:1:2::" + i)).status, 303);
  const stopped = await from("2001:db8:1:2:ffff::9");
  assert.equal(stopped.status, 429);
  assert.match(await stopped.text(), /Please wait a minute/);
  assert.equal((await from("2001:db8:1:3::1")).status, 303);
  assert.equal((await from("192.0.2.7")).status, 303);
});

// Every Cloudflare Worker reaches SPAWN from the same address, so a project's
// server shares its address with strangers.
test("nobody can use up a project's limit and leave its guests stuck", async (t) => {
  const south = { world: "south-garden", label: "South Garden", origin: "https://south.example", admit: true };
  const keys = { [route.world]: random(), [south.world]: random() };
  const service = await startRuntime(
    {
      XWIB_ORIGIN: spawn, XWIB_ROUTES: JSON.stringify([route, south]),
      XWIB_KEY_NORTH_GARDEN: keys[route.world], XWIB_KEY_SOUTH_GARDEN: keys[south.world],
    },
    { limits: { visitor: 3, partner: 12 } },
  );
  t.after(() => service.close());
  await withinOneMinute();
  const call = async (op, visit, { world = route.world, key = keys[world], ...fields } = {}) => {
    const reply = await edge.fetch(
      new Request(spawn + "/xwib/v1/" + op, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "2001:db8:cf::1", "content-type": "application/json",
          ...(key && { authorization: "Bearer " + key }),
        },
        body: JSON.stringify({ world, visit, ...fields }),
      }),
      { XWIB: service },
    );
    return reply.status;
  };
  const prepare = (visit, world) =>
    call("prepare", visit, { world, state: random(), challenge: random(), codeHash: random(), returnChallenge: random() });
  const times = async (n, run) => {
    const codes = [];
    for (let i = 0; i < n; i++) codes.push(await run());
    return codes;
  };
  const away = random();
  assert.equal(await prepare(away), 200);

  // Without the key, or with a wrong one.
  assert.deepEqual(new Set(await times(20, () => call("status", away, { key: null }))), new Set([401]));
  assert.deepEqual(new Set(await times(20, () => call("abort", away, { key: random() }))), new Set([401]));
  assert.equal(await call("status", away), 200, "a flood without the key");

  // Through the project's own pages: one player asks about one visit nonstop,
  // then starts as many as the world may, then cancels as many.
  const rude = random();
  assert.equal(await prepare(rude), 200);
  assert.equal((await times(20, () => call("status", rude))).at(-1), 429);
  assert.equal(await call("status", away), 200, "a flood about another visit");
  assert.equal((await times(4, () => prepare(random()))).at(-1), 429);
  assert.equal(await call("status", away), 200, "a flood of new visits");
  assert.equal((await times(4, () => call("abort", random()))).at(-1), 429);
  assert.equal(await call("status", away), 200, "a flood of unknown cancellations");
  assert.equal(await call("abort", away), 200, "cancelling a visit that exists creates nothing");
  const unseen = random();
  assert.equal(await call("abort", unseen), 429);
  assert.equal(await call("status", unseen), 404, "a refused cancellation leaves no record");
  assert.equal(await prepare(random(), south.world), 200, "another world is not affected");
});

test("without its rate limits the visit service stays closed", async () => {
  const { default: worker } = await import("../worker.mjs");
  const env = { XWIB_ORIGIN: spawn, XWIB_ROUTES: "[]" };
  const reply = await worker.fetch(new Request(spawn + "/.well-known/xwib-world.json"), env);
  assert.equal(reply.status, 503);
  const limit = { limit: async () => { throw Error("outage"); } };
  const open = await worker.fetch(new Request(spawn + "/.well-known/xwib-world.json"), {
    ...env, VISITOR_LIMIT: limit, PARTNER_LIMIT: limit,
  });
  assert.equal(open.status, 200, "a limiter outage does not strand returning guests");
});

test("the packed kit holds what a partner needs and nothing else", async () => {
  assert.deepEqual(kit.files, [
    "GUIDE.md", "LICENSE", "PROTOCOL.md", "README.md", "browser.d.ts", "browser.mjs", "check.mjs", "example.mjs",
    "index.d.ts", "index.mjs", "links.d.ts", "links.mjs", "node.d.ts", "node.mjs", "package.json", "spatial.d.ts",
    "spatial.mjs", "stores.mjs", "views.mjs",
  ]);
  const { stdout } = await kit.node(["--input-type=module", "-e",
    `for (const p of ["", "/links", "/browser", "/spatial", "/node"]) console.log(Object.keys(await import("@xwib/partner" + p)).join());`]);
  assert.equal(stdout.trim().split("\n").length, 5);
  const root = fileURLToPath(new URL("..", import.meta.url));
  const guide = await readFile(root + "partner/GUIDE.md", "utf8");
  assert.ok(guide.includes(`xwib-partner-v${kit.version}/xwib-partner-${kit.version}.tgz`), "the guide installs this version");
  for (const file of ["GUIDE.md", "README.md"]) {
    assert.doesNotMatch(await readFile(root + "partner/" + file, "utf8"), /spawn\.example/, file + " has the real address");
  }
});

// Nobody owns the kit's names on npm. A command that looks one up there could
// download a stranger's program and hand it the key.
test("the guide's check runs the installed kit and never looks for a program on npm", async () => {
  for (const file of ["GUIDE.md", "README.md", "PROTOCOL.md"]) {
    const text = await readFile(resolve(kit.dir, "node_modules/@xwib/partner", file), "utf8");
    const fetched = [...text.matchAll(/\b(?:npx|npm exec|bunx|(?:npm|pnpm|yarn) (?:dlx|add|i|install)) +(\S+)/g)].map((m) => m[1]);
    for (const name of fetched) assert.match(name, /^(?:wrangler$|https:\/\/github\.com\/Spawn-Backrooms\/|\.\/)/, file);
  }
  const { bin } = JSON.parse(await readFile(resolve(kit.dir, "node_modules/@xwib/partner/package.json"), "utf8"));
  assert.equal(bin, undefined, "no command name that people would try with npx");
  const guide = await readFile(resolve(kit.dir, "node_modules/@xwib/partner/GUIDE.md"), "utf8");
  const [, settings, path] = /^((?:XWIB_\w+=\S+ )+)node (\S+\.mjs)$/m.exec(guide);
  const env = Object.fromEntries(settings.trim().split(" ").map((pair) => pair.split("=")));
  // "your-key" is refused before anything is sent.
  await assert.rejects(kit.node([path], { env }), ({ code, stderr }) => code === 1 && /^The key must be 43 characters/.test(stderr));
});

test("the setup check names the one thing to fix and never prints the key", async (t) => {
  const { checkPortal } = await import("../partner/check.mjs");
  const secret = random();
  const serve = async (env) => {
    const service = env && (await startRuntime({ XWIB_ORIGIN: spawn, ...env }));
    if (service) t.after(() => service.close());
    return (url, init) => edge.fetch(new Request(url, init), service ? { XWIB: service } : {});
  };
  const check = async (send, extra) => {
    const steps = await checkPortal({ world: route.world, origin: world, secret, fetch: send, ...extra });
    assert.ok(!JSON.stringify(steps).includes(secret));
    return steps.find((s) => !s.ok)?.problem ?? steps.length;
  };
  const XWIB_ROUTES = JSON.stringify([route]);
  assert.match(await check(await serve()), /not switched on/);
  assert.match(await check(await serve({ XWIB_ROUTES: "[]" })), /same key/);
  const closed = JSON.stringify([{ ...route, admit: false }]);
  assert.match(await check(await serve({ XWIB_ROUTES: closed, XWIB_KEY_NORTH_GARDEN: secret })), /not letting players in/);
  const open = await serve({ XWIB_ROUTES, XWIB_KEY_NORTH_GARDEN: secret });
  assert.match(await check(open, { origin: "https://other.example" }), /would send players/);
  assert.equal(await check(open), 3);
  assert.match(await check(async () => { throw Error("offline"); }), /No answer/);
});
