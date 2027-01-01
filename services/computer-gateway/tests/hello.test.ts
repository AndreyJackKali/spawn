import assert from "node:assert/strict";
import test from "node:test";
import { readHello } from "../src/hello.ts";

function buildClientHello(sniHost: string | null, trailingBytes: Buffer = Buffer.alloc(0)): Buffer {
  const extensions: Buffer[] = [];
  if (sniHost !== null) {
    const hostBytes = Buffer.from(sniHost, "latin1");
    const entry = Buffer.alloc(1 + 2 + hostBytes.byteLength);
    entry[0] = 0;
    entry.writeUInt16BE(hostBytes.byteLength, 1);
    hostBytes.copy(entry, 3);
    const list = Buffer.alloc(2 + entry.byteLength);
    list.writeUInt16BE(entry.byteLength, 0);
    entry.copy(list, 2);
    const ext = Buffer.alloc(4 + list.byteLength);
    ext.writeUInt16BE(0, 0);
    ext.writeUInt16BE(list.byteLength, 2);
    list.copy(ext, 4);
    extensions.push(ext);
  }
  const extBlock = Buffer.concat(extensions);
  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]), // version
    Buffer.alloc(32),          // random
    Buffer.from([0x00]),       // session id len
    Buffer.from([0x00, 0x02, 0x13, 0x01]), // cipher suites
    Buffer.from([0x01, 0x00]), // compression
    Buffer.from([(extBlock.byteLength >> 8) & 0xff, extBlock.byteLength & 0xff]),
    extBlock,
    trailingBytes,
  ]);
  const hs = Buffer.alloc(4 + body.byteLength);
  hs[0] = 1; // ClientHello
  hs.writeUIntBE(body.byteLength, 1, 3);
  body.copy(hs, 4);
  const rec = Buffer.alloc(5 + hs.byteLength);
  rec[0] = 0x16; rec[1] = 0x03; rec[2] = 0x01;
  rec.writeUInt16BE(hs.byteLength, 3);
  hs.copy(rec, 5);
  return rec;
}

test("readHello rejects empty SNI hostnames and trailing bytes after extensions", () => {
  assert.deepEqual(readHello(buildClientHello("example.com")), { name: "example.com" });
  assert.equal(readHello(buildClientHello("")), "wrong");
  assert.equal(readHello(buildClientHello("example.com", Buffer.from([0x00]))), "wrong");
});
