import { Transform, type TransformCallback } from "node:stream";

/** Everything that would give a key away, in the forms in which a site may repeat it.
 * Any letter of them may also be percent-encoded in what it sends. */
export function formsOf(value: string): Buffer[] {
  const plain = new Set([value]), forms = new Set<string>();
  const token = value.slice(value.lastIndexOf(" ") + 1);
  if (token.length >= 8) plain.add(token);
  // A user name and a password travel together, and the password alone is enough.
  if (/^basic /i.test(value)) {
    const pair = Buffer.from(token, "base64").toString("latin1"), password = pair.slice(pair.indexOf(":") + 1);
    plain.add(pair);
    if (password.length >= 8) plain.add(password);
  }
  for (const one of plain) {
    const bytes = Buffer.from(one, "latin1");
    for (const form of [one, JSON.stringify(one).slice(1, -1), JSON.stringify(one).slice(1, -1).replaceAll("/", "\\/"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), bytes.toString("hex"), bytes.toString("hex").toUpperCase()]) forms.add(form);
  }
  return [...forms].filter((form) => form.length >= 8).sort((a, b) => b.length - a.length).map((form) => Buffer.from(form, "latin1"));
}

const PERCENT = 0x25, SPACE = 0x20, PLUS = 0x2b;
const hexOf = (byte: number | undefined) => (byte === undefined ? -1 : byte >= 0x30 && byte <= 0x39 ? byte - 0x30 : (byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x66 ? (byte | 0x20) - 0x57 : -1);
/** Where `form` ends if it begins at `at`, letter by letter plain or percent-encoded.
 * -1 when it isn't there, and Infinity when the bytes end before that is certain. */
function endOf(bytes: Buffer, at: number, form: Buffer): number {
  let next = at;
  for (const letter of form) {
    if (next >= bytes.byteLength) return Infinity;
    const byte = bytes[next]!;
    if (byte === PERCENT && letter !== PERCENT) {
      const high = hexOf(bytes[next + 1]), low = hexOf(bytes[next + 2]);
      if (next + 1 >= bytes.byteLength || (high === letter >> 4 && next + 2 >= bytes.byteLength)) return Infinity;
      if (high * 16 + low !== letter || low < 0) return -1;
      next += 3;
    } else if (byte === letter || (letter === SPACE && byte === PLUS)) next += letter === PERCENT && bytes[next + 1] === 0x32 && bytes[next + 2] === 0x35 ? 3 : 1;
    else return -1;
  }
  return next;
}
/** The next place at which `form` could begin. */
function beginOf(bytes: Buffer, from: number, form: Buffer): number {
  const plain = bytes.indexOf(form[0]!, from), encoded = bytes.indexOf(PERCENT, from);
  return plain < 0 ? encoded : encoded < 0 ? plain : Math.min(plain, encoded);
}

/** Puts stars in place of a key. As many as it had letters, so that sizes stay true. */
export function hide(bytes: Buffer, forms: readonly Buffer[]): Buffer {
  let out = bytes;
  for (const form of forms) for (let at = beginOf(out, 0, form); at >= 0;) {
    const end = endOf(out, at, form);
    if (end < 0 || end === Infinity) { at = beginOf(out, at + 1, form); continue; }
    if (out === bytes) out = Buffer.from(bytes);
    out.fill("*", at, end);
    at = beginOf(out, end, form);
  }
  return out;
}

/** The same for a stream. It holds back only what could be the start of a key, so an answer that comes word by word still does. */
export class Hide extends Transform {
  private forms: readonly Buffer[];
  private held: Buffer = Buffer.alloc(0);
  constructor(forms: readonly Buffer[]) { super(); this.forms = forms; }
  override _transform(part: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const bytes = hide(this.held.byteLength > 0 ? Buffer.concat([this.held, part]) : part, this.forms), keep = Math.max(...this.forms.map((form) => startAtEnd(bytes, form)));
    this.held = Buffer.from(bytes.subarray(bytes.byteLength - keep));
    done(null, bytes.subarray(0, bytes.byteLength - keep));
  }
  override _flush(done: TransformCallback): void { done(null, this.held); }
}
/** How many of the last bytes could be the first ones of `form`. */
function startAtEnd(bytes: Buffer, form: Buffer): number {
  for (let at = beginOf(bytes, Math.max(0, bytes.byteLength - form.byteLength * 3), form); at >= 0; at = beginOf(bytes, at + 1, form)) if (endOf(bytes, at, form) === Infinity) return bytes.byteLength - at;
  return 0;
}
