import assert from "node:assert/strict";
import test from "node:test";
import { hostAndPort } from "../src/main.ts";

test("hostAndPort parses hostname:port and bare IPv6 and rejects invalid or out-of-range ports", () => {
  assert.deepEqual(hostAndPort("localhost:8080"), { host: "localhost", port: 8080 });
  assert.deepEqual(hostAndPort("localhost"), { host: "localhost", port: 80 });
  assert.deepEqual(hostAndPort("fd00::1"), { host: "fd00::1", port: 80 });
  assert.deepEqual(hostAndPort("[::1]:0"), { host: "::1", port: 0 });
  for (const bad of ["", "10.64.0.1:65536", "10.64.0.1:99999", "[::1]:65536", "localhost:abc", "[::1", "10.64.0.1:"]) {
    assert.throws(() => hostAndPort(bad), bad);
  }
});
