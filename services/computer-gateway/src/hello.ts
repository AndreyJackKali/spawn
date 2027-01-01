/** Reads the name of the site out of the first message of a TLS connection.
 *
 * Nothing is decrypted. The name is sent in the clear, and has to be the one
 * that the program asked the gateway for. */
export type Hello = { name: string } | "more" | "wrong";
/** Larger ones exist only to fill memory. */
export const HELLO_MOST = 32 * 1024;

class Short extends Error {}
class Reader {
  private bytes: Buffer;
  private at = 0;
  constructor(bytes: Buffer) { this.bytes = bytes; }
  get left(): number { return this.bytes.byteLength - this.at; }
  number(size: 1 | 2 | 3): number { return this.take(size).readUIntBE(0, size); }
  take(size: number): Buffer {
    if (this.left < size) throw new Short();
    return this.bytes.subarray(this.at, (this.at += size));
  }
}

export function readHello(bytes: Buffer): Hello {
  // One message can come in several records.
  const records = new Reader(bytes), parts: Buffer[] = [];
  let have = 0, need = 4, whole = false;
  while (!whole) {
    if (records.left > 0 && bytes[bytes.byteLength - records.left] !== 0x16) return "wrong";
    if (records.left < 5) return "more";
    records.number(1);
    if (records.number(1) !== 3) return "wrong";
    records.number(1);
    const size = records.number(2);
    if (size === 0 || size > 16_640) return "wrong";
    const part = records.take(Math.min(size, records.left));
    parts.push(part); have += part.byteLength;
    if (have >= 4) {
      const head = Buffer.concat(parts, 4);
      if (head[0] !== 1) return "wrong";
      need = 4 + head.readUIntBE(1, 3);
      if (need > HELLO_MOST) return "wrong";
    }
    whole = have >= need && have >= 4;
    if (!whole && part.byteLength < size) return "more";
  }
  try { return nameIn(new Reader(Buffer.concat(parts).subarray(4, need))); } catch (error) {
    // It said that it was whole, so what is missing never comes.
    if (error instanceof Short) return "wrong";
    throw error;
  }
}
function nameIn(hello: Reader): Hello {
  hello.take(2 + 32);
  hello.take(hello.number(1));
  hello.take(hello.number(2));
  hello.take(hello.number(1));
  const extensions = new Reader(hello.take(hello.number(2)));
  if (hello.left > 0) return "wrong";
  let name: string | null = null;
  while (extensions.left > 0) {
    const kind = extensions.number(2), body = extensions.take(extensions.number(2));
    if (kind !== 0) continue;
    // Two names would let the site read another one than was checked here.
    if (name !== null) return "wrong";
    const outer = new Reader(body), names = new Reader(outer.take(outer.number(2)));
    if (outer.left > 0 || names.number(1) !== 0) return "wrong";
    const nameLen = names.number(2);
    if (nameLen === 0) return "wrong";
    name = names.take(nameLen).toString("latin1").toLowerCase();
    if (names.left > 0) return "wrong";
  }
  return name === null ? "wrong" : { name };
}
