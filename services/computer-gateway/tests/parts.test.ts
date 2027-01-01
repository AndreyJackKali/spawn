import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Outside, isPublic } from "../src/address.ts";
import { Hide, formsOf, hide } from "../src/hide.ts";
import { under } from "../src/book.ts";
import { hostAndPort, readSettings } from "../src/main.ts";

import { whoOnVirtax } from "../src/who.ts";

test("only addresses of the public internet are outside", () => {
  for (const address of ["1.1.1.1", "8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4001::1", "::ffff:1.1.1.1"]) assert.equal(isPublic(address), true, address);
  for (const address of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "192.0.0.1", "168.63.129.16",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "64:ff9b::a00:1", "2002:a00:1::", "2001::1", "2001:db8::1", "3fff::1", "fec0::1", "", "localhost", "1.1.1", "0x7f.1",
  ]) assert.equal(isPublic(address), false, address);
});

test("this server and SPAWN's others are not outside, whatever their address", () => {
  const outside = new Outside(["8.8.4.0/24", "2606:4700::/32", "9.9.9.9"], () => ["1.2.3.4", "2a00::5"]);
  assert.deepEqual(["1.1.1.1", "1.2.3.4", "::ffff:1.2.3.4", "8.8.4.4", "9.9.9.9", "2606:4700::1", "2a00::5", "2a00::6", "10.0.0.1"].map((address) => outside.has(address)), [true, false, false, false, false, false, false, true, false]);
  assert.throws(() => new Outside(["spawn.example"]));
});

test("a path is under another only when nobody could read it otherwise", () => {
  for (const [path, allowed] of [["/v1/chat", "/v1/"], ["/v1/", "/v1/"], ["/v1", "/v1"], ["/v1/a", "/v1"], ["/v1/a%20b", "/v1/"], ["/v1/a..b", "/v1/"], ["/x", "/"], ["/v1/a/", "/v1/"]] as const) assert.equal(under(path, allowed), true, path);
  for (const [path, allowed] of [["/v1", "/v1/"], ["/v10", "/v1"], ["/v2/x", "/v1/"], ["/v1/../v2", "/v1/"], ["/v1/%2e%2e/v2", "/v1/"], ["/v1/.%2E/v2", "/v1/"], ["/v1/..;/v2", "/v1/"], ["/v1/./x", "/v1/"], ["/v1//x", "/v1/"], ["/v1\\..\\v2", "/v1"], ["/v1/%2fx", "/v1/"], ["/v1/%252e%252e/v2", "/v1/"], ["/v1/a b", "/v1/"], ["/v1/\u00e4", "/v1/"], ["//v1/", "/"]] as const) assert.equal(under(path, allowed), false, path);
});

test("a key is hidden in every form that a site may repeat, cut anywhere", async () => {
  const token = `sk/${randomBytes(18).toString("base64")}+x`, forms = formsOf(`Bearer ${token}`);
  const every = (one: string) => [...Buffer.from(one, "latin1")].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  const text = Buffer.from([`plain ${token}.`, `url ${encodeURIComponent(token)}`, `json ${JSON.stringify({ token })}`, `php ${token.replaceAll("/", "\\/")}`, `packed ${Buffer.from(token).toString("base64")}`, `both ${Buffer.from(`Bearer ${token}`).toString("base64")}`, `hex ${Buffer.from(token).toString("hex")}`, `every letter ${every(token)}`, `some ${token.slice(0, 5)}${every(token.slice(5, 9)).toUpperCase()}${token.slice(9)}`, `100% sure, 5%20 off`, "and the rest"].join("\n"));
  const wanted = hide(text, forms);
  assert.equal(wanted.byteLength, text.byteLength);
  for (const part of [token, every(token), encodeURIComponent(token), Buffer.from(token).toString("base64").replace(/=+$/, ""), Buffer.from(token).toString("hex")]) assert.equal(wanted.includes(part), false);
  assert.ok(wanted.includes("and the rest") && wanted.includes("plain ***") && wanted.includes("100% sure, 5%20 off"));
  // Whatever is left can't be decoded into it either.
  assert.equal(decodeURIComponent(wanted.toString().replace(/100% sure/, "")).includes(token), false);
  for (const size of [1, 2, 3, 7, 50, 1000]) {
    const stream = new Hide(forms), parts: Buffer[] = [];
    stream.on("data", (part: Buffer) => parts.push(part));
    for (let at = 0; at < text.byteLength; at += size) stream.write(text.subarray(at, at + size));
    await new Promise<void>((resolve) => { stream.on("end", resolve); stream.end(); });
    assert.ok(Buffer.concat(parts).equals(wanted), `parts of ${size}`);
  }
  const basic = formsOf(`Basic ${Buffer.from("room:very secret").toString("base64")}`);
  assert.equal(hide(Buffer.from("it was very secret"), basic).toString(), "it was ***********");
});

test("a key is hidden however its letters are written out, and wherever it lies in Base64", async () => {
  const key = 'sk+very/secret=0123456789&x"\\', value = `Bearer ${key}`, forms = formsOf(value);
  const every = (write: (code: number) => string) => [...value].map((letter) => write(letter.charCodeAt(0))).join(""), hex = (code: number, length = 2) => code.toString(16).padStart(length, "0");
  const page = (text: string) => text.replaceAll("&", "&amp;").replaceAll("+", "&#43;").replaceAll("=", "&#x3D;").replaceAll("/", "&sol;").replaceAll('"', "&quot;"), json = (text: string) => JSON.stringify(text).slice(1, -1);
  const ways: Record<string, string> = {
    page: page(value), "page, twice": page(page(value)), "json, unicode": every((code) => `\\u${hex(code, 4)}`), "json, some": json(value).replaceAll("&", "\\u0026").replaceAll("=", "\\u003D").replaceAll("+", "\\u002b"), "json, twice": json(json(value)),
    "percent, twice": encodeURIComponent(encodeURIComponent(value)), "percent, three times": encodeURIComponent(encodeURIComponent(encodeURIComponent(value))), "a form": new URLSearchParams({ value }).toString(), hex: every((code) => `\\x${hex(code)}`), "page in json": json(page(value)),
  };
  for (const [name, text] of Object.entries(ways)) {
    const out = hide(Buffer.from(`<${text}>`, "latin1"), forms).toString("latin1");
    assert.match(out, /^<(?:value=)?\*+>$/, `${name}: ${out}`);
  }
  for (const around of ["", "a", "ab", "abc", "authorization: "]) for (const encoding of ["base64", "base64url"] as const) {
    const out = hide(Buffer.from(Buffer.from(`${around}${value}${around}`, "latin1").toString(encoding), "latin1"), forms).toString("latin1"), left = Buffer.from(out.replaceAll("*", "A"), "base64").toString("latin1");
    assert.ok(out.includes("*".repeat(40)) && !left.includes(key.slice(0, 4)) && !left.includes(key.slice(-4)), `${encoding} after ${around}: ${out}`);
  }
  // Cut anywhere, it is the same.
  const text = Buffer.from(Object.values(ways).join("\n"), "latin1"), whole = hide(text, forms);
  for (const size of [1, 3, 17]) {
    const stream = new Hide(forms), parts: Buffer[] = [];
    stream.on("data", (part: Buffer) => parts.push(part));
    for (let at = 0; at < text.byteLength; at += size) stream.write(text.subarray(at, at + size));
    await new Promise<void>((resolve) => { stream.on("end", resolve); stream.end(); });
    assert.ok(Buffer.concat(parts).equals(whole), `parts of ${size}`);
  }
  const other = "100% sure &amp; done \\n C:\\users &nbsp; 5 + 5 = 10 %zz &#; \\u00";
  assert.equal(hide(Buffer.from(other), forms).toString(), other);
});

test("looking for a key takes twice as long for twice as much, whatever a site sends", () => {
  const forms = formsOf("Bearer sk-very-secret-0123456789");
  const time = (fill: string, bytes: number) => { const all = Buffer.from(fill.repeat(Math.ceil(bytes / fill.length)).slice(0, bytes), "latin1"); let least = Infinity; for (let turn = 0; turn < 8; turn++) { const begun = performance.now(); hide(all, forms); least = Math.min(least, performance.now() - begun); } return least; };
  time("%", 65_536);
  for (const fill of ["%", "%25", "\\", "&", "&amp;", "B", "s", "Bearer sk-very-secret-012345678x", "plain text "]) {
    const little = time(fill, 16_384), much = time(fill, 262_144);
    assert.ok(much < Math.max(little, 0.05) * 16 * 5, `${fill}: ${little.toFixed(2)} ms, and ${much.toFixed(2)} ms for 16 times as much`);
  }
});

test("an answer that comes word by word isn't held back", () => {
  const stream = new Hide(formsOf("Bearer sk-0123456789")), seen: string[] = [];
  stream.on("data", (part: Buffer) => seen.push(part.toString()));
  stream.write("Hello "); stream.write("world s"); stream.write("k-01 no");
  assert.deepEqual(seen, ["Hello ", "world ", "sk-01 no"]);
});

test("who calls is virtax's word, and a machine without SPAWN's labels is nobody", async () => {
  const id = "cmp_" + "a".repeat(24), ask = (labels: Record<string, string | undefined> | undefined) => whoOnVirtax({ whoIs: async () => ({ id: "mch_1", labels }) as never })("10.0.0.2");
  assert.deepEqual(await ask({ "spawn.computer": id, "spawn.generation": "3" }), { machine: "mch_1", computer_id: id, generation: 3 });
  for (const labels of [undefined, {}, { "spawn.computer": id }, { "spawn.computer": "x", "spawn.generation": "1" }, { "spawn.computer": id, "spawn.generation": "0" }]) assert.equal(await ask(labels), null);
  assert.equal(await whoOnVirtax({ whoIs: async () => undefined })("10.0.0.2"), null);
});

test("settings and the address that virtax gives", () => {
  assert.deepEqual([hostAndPort("10.64.0.1:80"), hostAndPort("10.64.0.1"), hostAndPort("[fd00::1]:8080")], [{ host: "10.64.0.1", port: 80 }, { host: "10.64.0.1", port: 80 }, { host: "fd00::1", port: 8080 }]);
  assert.equal(readSettings({ control: "/run/spawn/control", refuse: [] }).control, "/run/spawn/control");
  for (const wrong of [null, {}, { control: "x", refuse: [] }, { control: "/x" }, { control: "/x", refuse: [1] }, { control: "/x", refuse: [], dns: "1.1.1.1" }]) assert.throws(() => readSettings(wrong));
});

test("Outside compares own IPv6 canonically and validates refuse entries", () => {
  const outside = new Outside(["::ffff:9.9.9.9"], () => ["2a00::5", "::ffff:1.2.3.4"]);
  assert.equal(outside.has("2a00:0:0:0:0:0:0:5"), false);
  assert.equal(outside.has("2A00:0000::0005"), false);
  assert.equal(outside.has("1.2.3.4"), false);
  assert.equal(outside.has("9.9.9.9"), false);
  assert.equal(outside.has("::ffff:9.9.9.9"), false);
  for (const bad of ["9.9.9.9/", "9.9.9.9/24/8", "9.9.9.9/abc", "9.9.9.9/33", "2606:4700::/129", "9.9.9.9/-1"]) {
    assert.throws(() => new Outside([bad]), `expected throw for ${bad}`);
  }
});
