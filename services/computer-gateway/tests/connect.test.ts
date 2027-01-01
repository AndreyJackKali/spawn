import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import test from "node:test";
import { Outside } from "../src/address.ts";
import { connectTo } from "../src/connect.ts";

test("connectTo accepts canonical IPv6 remoteAddress matching non-canonical lookup result", async () => {
  const fake = Object.assign(new EventEmitter(), {
    remoteAddress: "2606:4700:4700::1111",
    destroyed: false,
    destroy() { this.destroyed = true; return this; },
  });
  const socket = await connectTo("site.example", 443, {
    lookup: async () => ["2606:4700:4700:0:0:0:0:1111"],
    outside: new Outside([], () => []),
    dial: (() => {
      queueMicrotask(() => fake.emit("connect"));
      return fake as unknown as Socket;
    }) as never,
  });
  assert.equal(socket, fake);
  assert.equal(fake.destroyed, false);
});
