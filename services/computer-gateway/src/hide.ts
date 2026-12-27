import { Transform, type TransformCallback } from "node:stream";

/** Everything that would give a key away, in the forms in which a site may repeat it. */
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
    const bytes = Buffer.from(one, "latin1"), encoded = encodeURIComponent(one);
    for (const form of [one, encoded, encoded.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()), JSON.stringify(one).slice(1, -1), JSON.stringify(one).slice(1, -1).replaceAll("/", "\\/"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), bytes.toString("hex"), bytes.toString("hex").toUpperCase()]) forms.add(form);
  }
  return [...forms].filter((form) => form.length >= 8).sort((a, b) => b.length - a.length).map((form) => Buffer.from(form, "latin1"));
}

/** Puts stars in place of a key. As many as it had letters, so that sizes stay true. */
export function hide(bytes: Buffer, forms: readonly Buffer[]): Buffer {
  let out = bytes;
  for (const form of forms) for (let at = out.indexOf(form); at >= 0; at = out.indexOf(form, at + form.byteLength)) {
    if (out === bytes) out = Buffer.from(bytes);
    out.fill("*", at, at + form.byteLength);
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
  for (let at = bytes.indexOf(form[0]!, Math.max(0, bytes.byteLength - form.byteLength + 1)); at >= 0; at = bytes.indexOf(form[0]!, at + 1)) {
    if (bytes.compare(form, 0, bytes.byteLength - at, at) === 0) return bytes.byteLength - at;
  }
  return 0;
}
