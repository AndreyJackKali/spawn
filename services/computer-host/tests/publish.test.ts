import assert from "node:assert/strict";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { test, type TestContext } from "node:test";
import { cloneOf, noKeysIn, readRecipe } from "../../../protocol/spawn-backend/src/core/room-computer-recipe.ts";
import { overview, trialRoom, type Publication } from "../../../protocol/spawn-backend/src/core/room-computer-publish.ts";
import { COMPUTER_LIMITS, ComputerRefusal, makeOperation, setupCommandId, type PackView } from "../src/contract.ts";
import { KeySearch, isForKeys, looksLikeKey } from "../src/secrets.ts";
import { DeskBench } from "../src/testing/desk-bench.ts";
import { TOOLSET } from "../src/testing/host-bench.ts";
import type { TinyFile, TinyFiles } from "../src/testing/tiny-shell.ts";

const ROOM = "room-01", CLONE = "room-02";
const refuses = (code: string) => (error: unknown) => { assert.ok(error instanceof ComputerRefusal, String(error)); assert.equal(error.code, code); return true; };
const NEEDS = { sites: ["registry.npmjs.org"], keys: [{ name: "search", why: "Looks things up on the web." }], check: { words: ["test", "-e", "notes/plan.md"], folder: "", time_limit_seconds: 60 } };
/** Made to look like keys. None of them ever was one. */
const KEYS = { github: `ghp_${"aB3dE5fG7h".repeat(4).slice(0, 36)}`, aws: "AKIAIOSFODNN7ABCDEFG", labelled: 'API_TOKEN="q8Zr4Lk2Vx9Tn6Wb"', address: "postgres://me:s3cretpassw0rd@db.example.com/x" };

async function open(t: TestContext) {
  const b = await new DeskBench({ copies: true }).open();
  t.after(() => b.close());
  b.create(ROOM);
  assert.ok("data" in await b.ask(ROOM, { action: "write", request_key: "first", path: "notes/plan.md", content: "a plan\n" }));
  return b;
}
/** The files of the computer that a room has now. */
function files(b: DeskBench, room: string): TinyFiles {
  const { computer_id } = b.store.get(room)!, disk = [...b.bench.server.disks.values()].filter((one) => one.label?.computer_id === computer_id && [...one.files.keys()].some((path) => path.startsWith("/workspace")));
  assert.equal(disk.length, 1, `${disk.length} workspaces`);
  return disk[0]!.files;
}
function put(b: DeskBench, path: string, content: string | Uint8Array) {
  const all = files(b, ROOM);
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) all.set(`/workspace/${path.slice(0, at)}`, { type: "folder", modified_ms: 0 });
  all.set(`/workspace/${path}`, { type: "file", bytes: Buffer.from(content as string), modified_ms: 0 });
}
const content = (file: TinyFile | undefined) => (file?.type === "file" ? Buffer.from(file.bytes).toString() : `no file: ${file?.type}`);
const under = (all: TinyFiles) => [...all].filter(([path, file]) => path.startsWith("/workspace/") && file.type === "file").map(([path]) => path.slice(11)).sort();
async function steps(b: DeskBench, id: string, until: Publication["state"][]): Promise<Publication> {
  for (let count = 0; count < 200; count++) {
    const now = await b.publisher.step(id);
    if (until.includes(now.state)) return now;
    await b.round(); await b.pass(500);
  }
  throw new Error(JSON.stringify([b.publisher.get(id), b.store.list()]));
}
async function publish(b: DeskBench, paths: string[], needs = NEEDS): Promise<Publication> {
  const listed = await steps(b, b.publisher.begin(ROOM, { paths, needs }).publication_id, ["listed", "refused"]);
  assert.equal(listed.state, "listed", JSON.stringify(listed.problem));
  b.publisher.approve(listed.publication_id, listed.recipe_digest!);
  return steps(b, listed.publication_id, ["published", "refused"]);
}

for (const from of ["image", "point"]) test(`a clone has the picked files and nothing else, its machine made from the ${from}`, async (t) => {
  const b = await open(t);
  if (from === "point") await b.bench.host.provider.buildTemplate({ toolset: TOOLSET, image: `registry.example/toolset@${TOOLSET.digest}`, size: "small", boot_disk_bytes: 8 * 1024 ** 3 }, "op_point", { prepare: async (target) => { await b.bench.host.provider.files.write(target, "/etc/from-the-point", Buffer.from("yes")); }, compare: async () => {} });
  put(b, "private.txt", "not for others"); put(b, "tools/run.sh", "#!/bin/sh\necho hi\n"); put(b, "tools/data.bin", new Uint8Array([0, 1, 2])); put(b, "tools/.git/config", "old"); put(b, ".spawn/cache/x", "kept here");
  files(b, ROOM).set("/workspace/tools/out", { type: "link", to: "/etc/passwd", modified_ms: 0 });
  const long = `tools/${"d".repeat(120)}/${"ü".repeat(60)}.txt`; put(b, long, "long");
  const listed = await steps(b, b.publisher.begin(ROOM, { paths: ["notes/plan.md", "tools"], needs: NEEDS }).publication_id, ["listed", "refused"]);
  assert.deepEqual(listed.recipe!.files.map((file) => [file.path, file.program, file.searched]), [["notes/plan.md", false, true], ["tools/data.bin", false, false], [long, false, true], ["tools/run.sh", true, true]], JSON.stringify(listed));
  assert.deepEqual(listed.left_out, [{ path: "tools/.git", why: "history" }, { path: "tools/out", why: "link" }]);
  // What the owner agrees to is this list and no other.
  assert.throws(() => b.publisher.approve(listed.publication_id, `sha256:${"0".repeat(64)}`), refuses("COMPUTER_GENERATION_STALE"));
  assert.throws(() => b.publisher.published(listed.publication_id), refuses("COMPUTER_FILE_UNKNOWN"));
  b.publisher.approve(listed.publication_id, listed.recipe_digest!);
  // From here on the owner's files can change. The version doesn't.
  put(b, "notes/plan.md", "changed since");
  const done = await steps(b, listed.publication_id, ["published", "refused"]);
  assert.equal(done.state, "published", JSON.stringify(done.problem));
  await b.until(() => b.store.get(trialRoom(done.publication_id, 1))!.seen === "removed");

  const recipe = b.publisher.published(done.publication_id), start = cloneOf(recipe, []);
  assert.deepEqual([start.sites, start.toolset], [[], recipe.toolset], "a site is the new owner's to approve");
  assert.throws(() => cloneOf(recipe, ["elsewhere.example"]), refuses("COMPUTER_REQUEST_INVALID"));
  b.store.create({ room_id: CLONE, ...start, lease_generation: 1, powered: false });
  await b.round();
  assert.deepEqual([b.store.get(CLONE)!.seen, b.store.get(CLONE)!.server], ["none", null], "a clone starts turned off");
  b.store.setPower(CLONE, true, 2);
  const looked = await b.ask(CLONE, { action: "file", path: "notes/plan.md" });
  assert.ok("data" in looked && looked.data.kind === "file" && looked.data.untrusted_content === "a plan\n", JSON.stringify(looked));
  const clone = files(b, CLONE);
  assert.deepEqual(under(clone), ["notes/plan.md", "tools/data.bin", long, "tools/run.sh"].sort());
  assert.equal([...b.bench.server.disks.values()].some((one) => one.label?.computer_id === b.store.get(CLONE)!.computer_id && one.files.has("/etc/from-the-point")), from === "point");
  assert.deepEqual([content(clone.get("/workspace/tools/run.sh")), content(clone.get(`/workspace/${long}`))], ["#!/bin/sh\necho hi\n", "long"]);
  // Nothing of the owner's is anywhere on the server that a clone, or what is kept, could show.
  for (const [address, bytes] of b.kept) assert.ok(!bytes.includes("a plan") && !bytes.includes("not for others"), address);
  // Its files are its own: a second start doesn't put the published ones back.
  assert.ok("data" in await b.ask(CLONE, { action: "write", request_key: "mine", path: "mine.txt", content: "mine" }));
  b.store.ask(CLONE, "reset", { act: "reset" }, 2);
  await b.until(() => b.store.get(CLONE)!.generation === 2 && b.store.get(CLONE)!.seen === "awake");
  assert.ok(files(b, CLONE).has("/workspace/mine.txt"));
});

test("planted keys are refused, wherever they are, and nothing is sent", async (t) => {
  const b = await open(t), ask = async (paths: string[]) => steps(b, b.publisher.begin(ROOM, { paths, needs: NEEDS }).publication_id, ["listed", "refused"]);
  for (const [name, key] of Object.entries(KEYS)) put(b, `planted/${name}.txt`, `one line\n${key}\nanother\n`);
  // Across the edge of what is looked at together, in two bytes a letter, in a file that isn't text, and in a name.
  put(b, "planted/edge.txt", "x".repeat(128 * 1024 + 8 * 1024 - 20) + " " + KEYS.github + "\n" + "y ".repeat(100_000));
  put(b, "planted/wide.txt", Buffer.from(`a\n${KEYS.github}\n`, "utf16le"));
  put(b, "planted/raw.bin", Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(KEYS.aws), Buffer.from([0])]));
  put(b, `planted/${KEYS.github}`, "nothing");
  put(b, "planted/prod.env", "NAME=me"); put(b, "planted/.env", "NAME=me"); put(b, "planted/.ssh/config", "Host x"); put(b, "planted/clean.txt", "nothing here");
  const refused = await ask(["planted", "notes/plan.md"]);
  assert.deepEqual([refused.state, refused.problem?.code, refused.recipe], ["refused", "COMPUTER_SECRET_FOUND", null]);
  assert.deepEqual(refused.found.map((one) => one.path), under(files(b, ROOM)).filter((path) => path.startsWith("planted/") && path !== "planted/clean.txt" && !path.includes("/.")));
  assert.deepEqual(refused.found.filter((one) => one.what === "file_for_keys").map((one) => one.path), ["planted/prod.env"]);
  // Nobody who picks a folder sees these in it. By their own names they are refused.
  assert.deepEqual(refused.left_out, [{ path: "planted/.env", why: "hidden" }, { path: "planted/.ssh", why: "hidden" }]);
  for (const path of ["planted/.env", "planted/.ssh", "planted/.ssh/config"]) assert.deepEqual((await ask([path])).found.map((one) => one.what), ["file_for_keys"], path);
  assert.equal(b.kept.size, 0, "it was sent before it was looked through");
  assert.ok(!JSON.stringify({ ...refused, found: [] }).includes("ghp_"));
  // The recipe's own words are for everybody too.
  assert.throws(() => b.publisher.begin(ROOM, { paths: ["notes"], needs: { ...NEEDS, check: { ...NEEDS.check, words: ["curl", KEYS.address] } } }), refuses("COMPUTER_SECRET_FOUND"));
  assert.equal((await ask(["planted/clean.txt", "notes"])).state, "listed", "it can be tried again without them");
});

test("a key is found wherever a file is cut while it is read", async () => {
  const at = 128 * 1024, key = 2 * at - 20, bytes = Buffer.from(`${"x ".repeat(key / 2)}${KEYS.github}${" y".repeat(at)}`);
  // It is searched in windows, and the edge of one lies in the middle of the key.
  for (const size of [key + 1, key + 30, key + 39, 1000, 64 * 1024 + 7, 128 * 1024, bytes.byteLength]) {
    const search = new KeySearch();
    for (let from = 0; from < bytes.byteLength; from += size) await search.see(bytes.subarray(from, from + size));
    await search.end();
    assert.ok(search.found, `in pieces of ${size}`);
  }
});

test("no file takes long to look through, whatever its room wrote into it", async () => {
  // Each of these makes a pattern start anew at every letter.
  for (const unit of ["a-", "aA1-", "a.", "a_", "1,", "255 , ", "a@a.", "apple ", "API_KEY", "password : ", "//a:b", "0x12"]) {
    const search = new KeySearch(), from = performance.now();
    await search.see(Buffer.from(unit.repeat(Math.ceil(300_000 / unit.length)))); await search.end();
    // It took ten seconds and more before. A slow computer needs a fraction of one.
    assert.ok(performance.now() - from < 5_000, `${unit}: ${Math.round(performance.now() - from)} ms`);
  }
});

test("what looks like a key and what doesn't", () => {
  for (const text of [...Object.values(KEYS), "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456", "-----BEGIN PRIVATE KEY-----", "password: hunter2hunter2x"]) assert.ok(looksLikeKey(text), text);
  for (const text of ["const token = process.env.API_TOKEN;", "password: string;", "token = getToken(session)", '"integrity": "sha512-abc"', "The secret of a good plan is rest.", "secret_name = \"billing\"", "https://example.com/a:b@c"]) assert.ok(!looksLikeKey(text), text);
  for (const path of [".env", "a/.env.local", "id_rsa", "x.pem", ".aws/credentials", "a/.config/gcloud/x"]) assert.ok(isForKeys(path), path);
  for (const path of [".env.example", "env.ts", "keys.md", "a/config.json", "monkey.txt"]) assert.ok(!isForKeys(path), path);
});

/** Made at random for each run, in the forms that wallets and services use. None of them opens anything. */
const letters = (many: number, from: string) => Array.from({ length: many }, () => from[randomInt(from.length)]).join("");
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz", ALL = `${BASE58}0OIl`;
const WORDS = "apple river stone cloud table green horse window paper music garden silver".split(" ");
const made = (): Record<string, string> => ({
  "a Solana key file": JSON.stringify([...randomBytes(64)]), "one over several lines": JSON.stringify([...randomBytes(64)], null, 2), "a Solana key": letters(88, BASE58), "one of 87": `the wallet: ${letters(87, BASE58)}`,
  "a named Solana key": `SOLANA_PRIVATE_KEY=${letters(88, BASE58)}`, "an Ethereum key": `0x${randomBytes(32).toString("hex")}`, "a named one": `const privateKey = "0x${randomBytes(32).toString("hex")}";`, "a key among hashes": `private key for the tx: 0x${randomBytes(32).toString("hex")}`,
  "a phrase with a name": `mnemonic: ${WORDS.join(" ")}`, "a phrase in quotes": `Seed phrase = "${WORDS.join(" ")}"`, "a phrase as a list": `"mnemonic": ${JSON.stringify(WORDS)}`, "a phrase alone": WORDS.join(" "), "a long one": [...WORDS, ...WORDS].join(" "),
  "one with words that sentences have too": "then when where also any such only into just like other more", "one of those in a line": "words: then when where also any such only into just like other more",
  "one word on each line": WORDS.join("\n"), "the same from Windows": WORDS.join("\r\n"), "as a list": WORDS.map((word) => `- ${word}`).join("\n"), "in a program": `const words = [\n${WORDS.map((word) => `  "${word}",`).join("\n")}\n];`, "with empty lines": WORDS.join("\n\n"),
  "under a heading of one word": `seed\n${WORDS.join("\n")}`, "with one more below": `My recovery words\n${WORDS.join("\n")}\nfine`, "that begins with seed": ["seed", ...WORDS.slice(1)].join("\n"),
  "in rows of four": [0, 4, 8].map((at) => WORDS.slice(at, at + 4).join(" ")).join("\n"), "in rows with a short last one": [0, 4, 8, 12, 16].map((at) => [...WORDS, ...WORDS.slice(0, 6)].slice(at, at + 4).join(" ")).join("\n"), "in rows of six": [0, 6].map((at) => WORDS.slice(at, at + 6).join("  ")).join("\n"), "in capitals": WORDS.join(" ").toUpperCase(),
  "with capital letters": WORDS.map((word) => word[0]!.toUpperCase() + word.slice(1)).join("\n"), "as JSON in rows": `[\n${[0, 4, 8].map((at) => `  ${WORDS.slice(at, at + 4).map((word) => `"${word}"`).join(", ")}`).join(",\n")}\n]`, "under a heading, in rows": `Backup\n${WORDS.slice(0, 7).join(" ")}\n${WORDS.slice(5).join(" ")}`,
  "a key file, a number on each line": [...randomBytes(64)].join(",\n"), "a Bitcoin key": `K${letters(50, BASE58)}1`, "a test key": `sk_test_${letters(24, ALL)}`,
  "one over two lines": `seed phrase: ${WORDS.slice(0, 6).join(" ")}\n  ${WORDS.slice(6).join(" ")}`,
  "a numbered phrase": WORDS.map((word, at) => `${at + 1}. ${word}`).join("\n"),
  "a value with a label": `passphrase_two: "${letters(6, "abcdef")}12cd34!"`, "one inside a name": `"dbPasswordMain": "ab12-cd34-${letters(4, "0123456789")}"`, "a credential": `credential: "a1${letters(12, BASE58)}"`,
  "a password without digits": "DB_PASS=correcthorsebattery", "one in settings": "database:\n  password: correcthorsebatterystaple\n", "one in code": 'login({ user: "me", password: "correcthorsebattery" })',
  "a live key behind an equals sign": `STRIPE=sk_live_${letters(24, ALL)}`, "one with a name": `STRIPE_KEY=sk_live_${letters(24, ALL)}`, "a GitHub key behind one": `X=ghp_${letters(30, ALL)}a1B2c3`,
  "a key in an address": "https://mainnet.example-rpc.com/?api-key=1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "a login in a header": `curl -H 'Authorization: Bearer ${randomBytes(24).toString("hex")}' https://api.example`, "a basic one": "Authorization: Basic bWU6Y29ycmVjdGhvcnNl",
  "a signed token": `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${letters(43, BASE58)}`, "a Google key": `AIza${letters(35, ALL)}`,
});
test("wallet keys, seed phrases, passwords and logins are found, in files and in the recipe's own words", async () => {
  for (let round = 0; round < 40; round++) for (const [what, text] of Object.entries(made())) {
    const search = new KeySearch();
    await search.see(Buffer.from(`some text\n${text}\n// more\n`)); await search.end();
    assert.ok(search.found, `${what}: ${text}`);
    assert.throws(() => noKeysIn({ ...NEEDS, check: { ...NEEDS.check, words: ["echo", text] } }), refuses("COMPUTER_SECRET_FOUND"), what);
  }
  assert.throws(() => noKeysIn({ ...NEEDS, check: { ...NEEDS.check, words: ["echo", ...WORDS] } }), refuses("COMPUTER_SECRET_FOUND"));
});
test("what only looks a little like one may go", () => {
  const hash = randomBytes(32).toString("hex"), signature = letters(88, BASE58), address = letters(44, BASE58);
  for (const text of [
    `sha256: ${hash}`, `const txHash = "0x${hash}";`, `"blockHash": "0x${hash}"`, `bytes32 constant TOPIC = 0x${hash};`, `https://solscan.io/tx/${signature}`, `signature: ${signature}`, `The mint is ${address}.`, `const token = "${address}";`, `token: "0x${hash.slice(0, 40)}"`,
    "0x0000000000000000000000000000000000000000000000000000000000000001", JSON.stringify(Array.from({ length: 64 }, (_, at) => at)), JSON.stringify(Array.from({ length: 64 }, (_, at) => (at % 8) * 32)),
    "we walked along the river and then went home before the rain came down", "could take many small steps after dinner while others would still walk home", `${WORDS.slice(0, 5).join(" ")}\n${WORDS.slice(5).join(" ")}`, "Small Medium Large\nRed Green Blue\nCotton Linen", "Wallets:\n- solana\n- phantom\n- backpack\n", "they went along the river before dark and then came home again", "The seed is sown in spring, and it grows until autumn.", WORDS.concat("candle").join("\n"), WORDS.with(3, "from").join("\n"), WORDS.slice(1).join("\n"), WORDS.map((word) => `${word} = 1`).join("\n"), "tags: apple river stone cloud table green horse window",
    `"txid": "${signature}", "hash": "0x${hash}"`, "DB_PASS=", "DB_PASS=your-password-here", "DB_PASS=<password>", "DB_PASS=$OTHER", "MAX_TOKENS=100000", "TOKEN_LIMIT=1000000", "API_KEY = settings.API_KEY", 'password: "changeme"', "password: string", '{ "password": "Passwort" }', "password: z.string().min(12)",
    "tokenValue = scanMinimumNumberOfHexDigits(1);", "https://example.com/?key=home", "Authorization: Bearer <token>",
  ]) assert.ok(!looksLikeKey(text), text);
});
test("files that are there to hold keys are known by their names", () => {
  for (const path of ["prod.env", "keypair.json", "my-keypair.json", "wallet.json", "secrets.yml", "a/secrets.toml", ".streamlit/secrets.toml", ".dev.vars", ".dev.vars.staging", "terraform.tfstate", "terraform.tfstate.backup", "x.tfvars", ".wrangler/state/x", "id_ed25519.bak", ".env~", ".env.swp", "wallet.json.old", "cookies.txt", ".mcp.json", "my.ppk", ".config/solana/cli.yml", ".bash_history", ".claude/settings.local.json", ".codex/auth.json", "a/.config/gh/hosts.yml"]) assert.ok(isForKeys(path), path);
  for (const path of ["secrets.md", "src/secrets.ts", "wallet.ts", "history.md", "history", "auth.ts", "cookies.md", "token.json", "secrets.example.yml", ".env.example", "environment.yml", "keyboard.json", "walletconnect.json"]) assert.ok(!isForKeys(path), path);
});

test("the owner sees each file, its kind, and which to look at, and gets no hidden one that wasn't picked", async (t) => {
  const b = await open(t), hash = randomBytes(32).toString("hex");
  put(b, "app/main.ts", "export const one = 1;\n"); put(b, "app/readme.md", `Write to someone@company.dev, or look in /home/anna/notes.\n`); put(b, "app/lock.json", `{"sum":"${hash}"}`); put(b, "app/logo.png", new Uint8Array([137, 80, 0, 1])); put(b, "app/tool", new Uint8Array([127, 69, 76, 70, 0])); put(b, "app/rows.csv", "a,b\n"); put(b, "app/run.log", "started\n");
  put(b, "app/.bash_history", "ls\n"); put(b, "app/.claude/settings.local.json", "{}"); put(b, "app/.eslintrc", "{}"); put(b, "app/deep/.hidden/x.txt", "x");
  const listed = await steps(b, b.publisher.begin(ROOM, { paths: ["app", "app/.eslintrc", "notes"], needs: NEEDS }).publication_id, ["listed", "refused"]);
  assert.deepEqual(listed.recipe?.files.map((file) => [file.path, file.kind]), [["app/.eslintrc", "settings"], ["app/lock.json", "settings"], ["app/logo.png", "media"], ["app/main.ts", "code"], ["app/readme.md", "words"], ["app/rows.csv", "data"], ["app/run.log", "log"], ["app/tool", "other"], ["notes/plan.md", "words"]], JSON.stringify(listed));
  assert.deepEqual(listed.left_out, ["app/.bash_history", "app/.claude", "app/deep/.hidden"].map((path) => ({ path, why: "hidden" })));
  const shown = overview(listed);
  assert.deepEqual(shown.look_at, [{ path: "app/lock.json", holds: ["random"] }, { path: "app/logo.png", holds: ["unread"] }, { path: "app/readme.md", holds: ["email", "home_folder"] }, { path: "app/tool", holds: ["unread"] }]);
  assert.deepEqual([shown.kinds.map((one) => [one.kind, one.files]), shown.not_shown], [[["code", 1], ["words", 2], ["settings", 2], ["data", 1], ["log", 1], ["media", 1], ["other", 1]], 0]);
  // What to look at is for the owner. Everybody else gets the recipe.
  assert.ok(!JSON.stringify(listed.recipe).includes("look_at") && !JSON.stringify(listed.recipe).includes("home_folder"));
});

test("a setup or a check that fails on a new computer keeps it from being published, and says why", async (t) => {
  const b = await open(t);
  put(b, ".spawn/setup.sh", "exit 3");
  const failed = await publish(b, [".spawn/setup.sh", "notes"]);
  assert.deepEqual([failed.state, failed.problem?.step, failed.problem?.code], ["refused", "setup", "PUBLICATION_SETUP_FAILED"], JSON.stringify(failed));
  put(b, ".spawn/setup.sh", "echo ran >> done");
  const checked = await publish(b, [".spawn", "notes"], { ...NEEDS, check: { ...NEEDS.check, words: ["cat", "missing"] } });
  assert.deepEqual([checked.state, checked.problem?.step], ["refused", "check"]);
  // The owner can say yes to the same once more. It is tried on another new computer.
  b.publisher.approve(checked.publication_id, checked.recipe_digest!);
  assert.equal((await steps(b, checked.publication_id, ["published", "refused"])).state, "refused");
  const good = await publish(b, [".spawn", "notes"]);
  assert.equal(good.state, "published", JSON.stringify(good.problem));
  assert.equal(good.version, 3);
  await b.until(() => b.store.list().length === 1);
  assert.deepEqual(b.publisher.open(), []);
});

test("answers that get lost change nothing about what is published, and try nothing twice", async (t) => {
  const b = await open(t), seen = new Map<string, number>();
  put(b, ".spawn/setup.sh", "echo ran >> done");
  // The first two of every call are lost, one on its way there and one on its way back.
  b.onWay = (method, path) => { const call = `${method} ${path.split("?")[0]}`, times = (seen.get(call) ?? 0) + 1; seen.set(call, times); return path.startsWith("/v1/") && /packs|commands/.test(path) ? (times === 1 ? false : times === 2 ? "answer" : true) : true; };
  const done = await publish(b, [".spawn", "notes"]);
  assert.equal(done.state, "published", JSON.stringify(done.problem));
  assert.deepEqual([b.kept.size, b.store.list().filter((one) => one.room_id.startsWith("trial-")).length <= 1], [1, true]);
  b.onWay = () => true;
  // Its owner's computer may be long gone. What is published isn't.
  b.store.ask(ROOM, "gone", { act: "remove", without_saving: true }, 1);
  await b.until(() => b.store.get(ROOM) === null || b.store.get(ROOM)!.seen === "removed");
  b.store.create({ room_id: CLONE, ...cloneOf(b.publisher.published(done.publication_id), []), lease_generation: 1, powered: true });
  assert.ok("data" in await b.ask(CLONE, { action: "file", path: "notes/plan.md" }));
  await b.until(() => files(b, CLONE).has("/workspace/done"));
  assert.equal(content(files(b, CLONE).get("/workspace/done")), "ran\n", "its own setup ran, once");
});

test("the check waits for the end of the setup, and the files belong to the room's user", async (t) => {
  const b = await open(t), { provider } = b.bench.host, pipe = provider.pipe.bind(provider), owners: string[] = [], early: string[] = [];
  provider.pipe = (target, spec) => { if (spec.words[4] === "restore") owners.push(spec.words.at(-1)!); return pipe(target, spec); };
  put(b, ".spawn/setup.sh", "echo start; sleep 0.15; echo finish");
  b.onWay = (method, path) => {
    const trial = b.store.list().find((one) => one.room_id.startsWith("trial-"));
    if (method === "POST" && trial && path.startsWith(`/v1/computers/${trial.computer_id}/commands`) && b.commands.read(trial.computer_id, setupCommandId(trial.computer_id, 1)).ended_at === null) early.push(path);
    return true;
  };
  assert.equal((await publish(b, [".spawn", "notes"])).state, "published");
  assert.deepEqual([owners, early], [["room"], []]);
});

test("a computer with its tools and no files can be published, and withdrawing one leaves its clones alone", async (t) => {
  const b = await open(t), done = await publish(b, [], { ...NEEDS, sites: [], keys: [], check: { ...NEEDS.check, words: ["true"] } });
  assert.equal(done.state, "published", JSON.stringify(done.problem));
  assert.equal(cloneOf(done.recipe!, []).cloned_from, null);
  const other = await publish(b, ["notes"]);
  b.store.create({ room_id: CLONE, ...cloneOf(other.recipe!, []), lease_generation: 1, powered: true });
  b.publisher.withdraw(other.publication_id);
  assert.throws(() => b.publisher.published(other.publication_id), refuses("COMPUTER_FILE_UNKNOWN"));
  assert.throws(() => b.publisher.approve(other.publication_id, other.recipe_digest!), refuses("COMPUTER_REQUEST_INVALID"));
  assert.ok("data" in await b.ask(CLONE, { action: "file", path: "notes/plan.md" }));
  // One that is given up while it is tried leaves no computer behind.
  const listed = await steps(b, b.publisher.begin(ROOM, { paths: ["notes"], needs: NEEDS }).publication_id, ["listed"]);
  assert.throws(() => b.publisher.begin(ROOM, { paths: ["notes"], needs: NEEDS }), refuses("COMPUTER_LIMIT_REACHED"));
  b.publisher.approve(listed.publication_id, listed.recipe_digest!);
  await b.publisher.step(listed.publication_id); await b.round();
  b.publisher.withdraw(listed.publication_id);
  await b.until(() => b.store.list().length === 2);
});

test("published files that were changed where they are kept never reach a clone", async (t) => {
  const b = await open(t), done = await publish(b, ["notes"]), [address] = [...b.kept.keys()].filter((one) => one.includes(done.publication_id));
  const bytes = Buffer.from(b.kept.get(address!)!); bytes[bytes.byteLength - 20]! ^= 1; b.kept.set(address!, bytes);
  b.store.create({ room_id: CLONE, ...cloneOf(done.recipe!, []), lease_generation: 1, powered: true });
  b.store.ask(CLONE, "wake", { act: "wake" }, 1);
  await b.until(() => b.store.get(CLONE)!.seen === "failed");
  assert.equal(b.store.get(CLONE)!.problem?.code, "COMPUTER_PUBLICATION_BROKEN");
  assert.ok(![...b.bench.ports.open.keys()].includes(b.store.get(CLONE)!.computer_id), "it was opened");
});

test("only what an owner can name is packed, and only so much of it", async (t) => {
  const b = await open(t), record = b.store.get(ROOM)!;
  let serial = 0;
  const pack = (paths: string[], op = `op_${String(++serial).padStart(24, "0")}`) => b.client.pack("srv_one", makeOperation("pack_files", { op_id: op, computer_id: record.computer_id, generation: record.generation, expires_at: new Date(b.bench.ms + 60_000).toISOString(), input: { publication_id: `pub_${"1".repeat(24)}`, paths } }), b.place(`pub_${"1".repeat(24)}`), 20);
  const code = (view: PackView) => view.problem?.code;
  files(b, ROOM).set("/workspace/link", { type: "link", to: "/etc", modified_ms: 0 }); files(b, ROOM).set("/workspace/inside", { type: "link", to: "notes", modified_ms: 0 });
  for (const [path, why] of [["none", "COMPUTER_FILE_UNKNOWN"], ["link", "COMPUTER_PATH_REFUSED"], ["inside/plan.md", "COMPUTER_PATH_REFUSED"], [".git", "COMPUTER_FILE_UNKNOWN"]] as const) assert.equal(code(await pack([path])), why, path);
  put(b, ".git/HEAD", "x");
  assert.equal(code(await pack([".git/HEAD"])), "COMPUTER_PATH_REFUSED");
  await assert.rejects(pack(["../etc/passwd"]), refuses("COMPUTER_PATH_REFUSED"));
  await assert.rejects(pack([]), refuses("COMPUTER_REQUEST_INVALID"));
  // A real system follows a link in the middle of a path. What it leads to isn't what was named.
  const { files: calls } = b.bench.host.provider, { stat, stream } = calls;
  calls.stat = async (target, name) => stat.call(calls, target, (await calls.realpath(target, name)) ?? name);
  assert.equal(code(await pack(["inside/plan.md"])), "COMPUTER_PATH_REFUSED");
  calls.stat = stat;
  // What a program changes while it is read is not listed as something else.
  for (const other of ["a pl", "a plan and more"]) {
    calls.stream = async function* () { yield Buffer.from(other); };
    assert.equal(code(await pack(["notes"])), "COMPUTER_FILE_CHANGED", other);
  }
  calls.stream = stream;
  // The same call is the same pack, and another under its name is refused.
  const one = await pack(["notes"], `op_${"9".repeat(24)}`);
  assert.deepEqual(await pack(["notes"], `op_${"9".repeat(24)}`), one);
  assert.equal(one.files[0]!.sha256, `sha256:${createHash("sha256").update("a plan\n").digest("hex")}`);
  await assert.rejects(pack(["notes/plan.md"], `op_${"9".repeat(24)}`), refuses("COMPUTER_OPERATION_REUSED"));
  for (let index = 0; index <= COMPUTER_LIMITS.pickedFiles; index++) put(b, `many/${index}`, "x");
  assert.equal(code(await pack(["many"])), "COMPUTER_PICK_TOO_LARGE");
  put(b, "big/a", new Uint8Array(COMPUTER_LIMITS.pickedBytes)); put(b, "big/b", "x");
  assert.equal(code(await pack(["big"])), "COMPUTER_PICK_TOO_LARGE");
});

test("a recipe is only what its form says", async (t) => {
  const b = await open(t), { recipe } = await publish(b, ["notes"]);
  for (const over of [{ version: 0 }, { owner: "x" }, { bundle: null }, { files: [] }, { files: [recipe!.files[0], recipe!.files[0]] }, { needs: { ...recipe!.needs, keys: [{ name: "a", why: "x" }, { name: "a", why: "y" }] } }, { needs: { ...recipe!.needs, sites: ["10.0.0.1"] } }]) assert.throws(() => readRecipe({ ...recipe, ...over }), refuses("COMPUTER_REQUEST_INVALID"), JSON.stringify(over));
});

test("executable magic is detected across leading empty and single-byte stream chunks", async (t) => {
  const b = await open(t), record = b.store.get(ROOM)!;
  put(b, "bin/run.sh", "#!/bin/sh\necho ok\n");
  put(b, "bin/tool", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  const { files: calls } = b.bench.host.provider, originalStream = calls.stream.bind(calls);
  calls.stream = async function* (target, path) {
    yield Buffer.alloc(0);
    for await (const chunk of originalStream(target, path)) {
      for (let i = 0; i < chunk.byteLength; i++) yield chunk.subarray(i, i + 1);
    }
  };
  const view = await b.client.pack(
    "srv_one",
    makeOperation("pack_files", {
      op_id: `op_${"c".repeat(24)}`,
      computer_id: record.computer_id,
      generation: record.generation,
      expires_at: new Date(b.bench.ms + 60_000).toISOString(),
      input: { publication_id: `pub_${"c".repeat(24)}`, paths: ["bin"] },
    }),
    b.place(`pub_${"c".repeat(24)}`),
    20,
  );
  assert.equal(view.state, "done", JSON.stringify(view.problem));
  assert.deepEqual(
    view.files.map((file) => [file.path, file.program]),
    [["bin/run.sh", true], ["bin/tool", true]],
  );
});
