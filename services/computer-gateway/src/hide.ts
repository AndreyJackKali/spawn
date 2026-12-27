import { Transform, type TransformCallback } from "node:stream";

/** Everything that would give a key away, letter for letter. How a letter may be
 * written in what a site sends is `lettersAt`'s to know. */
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
    const bytes = Buffer.from(one, "latin1"), hex = bytes.toString("hex");
    for (const form of [one, hex, hex.toUpperCase(), ...packed(bytes)]) forms.add(form);
  }
  return [...forms].filter((form) => form.length >= 8).map((form) => Buffer.from(form, "latin1"));
}
/** In Base64 three letters become four, so in a longer text the same bytes read in one of three ways.
 * Of each only what these bytes alone decide: the letters at the ends hang on what is around them. */
function packed(bytes: Buffer): string[] {
  return [0, 1, 2].flatMap((before) => {
    const all = Buffer.concat([Buffer.alloc(before), bytes]).toString("base64").replace(/=+$/, "").slice(Math.ceil(before * 8 / 6), Math.floor((before + bytes.byteLength) * 8 / 6));
    return [all, all.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

const PERCENT = 0x25, SPACE = 0x20, PLUS = 0x2b, BACKSLASH = 0x5c, AND = 0x26;
/** Text that is written out twice has each sign for "what follows is written out" written out too. More often than this isn't looked for. */
const TIMES = 4;
const hexOf = (byte: number | undefined) => (byte === undefined ? -1 : byte >= 0x30 && byte <= 0x39 ? byte - 0x30 : (byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x66 ? (byte | 0x20) - 0x57 : -1);
const NAMES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", sol: "/", bsol: "\\", plus: "+", equals: "=", colon: ":", semi: ";", period: ".", comma: ",", lowbar: "_", num: "#", percnt: "%", dollar: "$", excl: "!", quest: "?", commat: "@", ast: "*", lpar: "(", rpar: ")",
  lsqb: "[", lbrack: "[", rsqb: "]", rbrack: "]", lcub: "{", lbrace: "{", rcub: "}", rbrace: "}", verbar: "|", vert: "|", Hat: "^", grave: "`", nbsp: " ",
};
/** `see` gets every letter that the bytes at `at` can stand for, and where the next one begins.
 * Whether they end in the middle of a letter is answered, because then nobody can say yet. */
function lettersAt(bytes: Buffer, at: number, see: (letter: number, next: number) => void): boolean {
  const byte = bytes[at]!, { byteLength: end } = bytes;
  see(byte, at + 1);
  if (byte === PLUS) see(SPACE, at + 1);
  else if (byte === PERCENT) {
    // %2F, and written out again %252F.
    for (let next = at + 1, times = 0; times < TIMES; times++) {
      if (next >= end) return true;
      const high = hexOf(bytes[next]);
      if (high < 0) return false;
      if (next + 1 >= end) return true;
      const low = hexOf(bytes[next + 1]);
      if (low < 0) return false;
      see(high * 16 + low, next + 2);
      if (high * 16 + low !== PERCENT) return false;
      next += 2;
    }
  } else if (byte === BACKSLASH) {
    // \/ and \u002F, and written out again \\/ and \\u002F.
    let next = at + 1;
    while (bytes[next] === BACKSLASH && next - at < 1 << TIMES) see(BACKSLASH, ++next);
    if (next >= end) return true;
    const kind = bytes[next]!, digits = kind === 0x75 ? 4 : kind === 0x78 ? 2 : 0;
    if (digits === 0) { see(kind, next + 1); return false; }
    let value = 0;
    for (let digit = 1; digit <= digits; digit++) {
      if (next + digit >= end) return true;
      const one = hexOf(bytes[next + digit]);
      if (one < 0) return false;
      value = value * 16 + one;
    }
    see(value, next + digits + 1);
  } else if (byte === AND) {
    // &#47; &#x2F; &sol; and written out again &amp;#47;
    let next = at + 1;
    for (let times = 0; times < TIMES; times++) {
      let stop = next;
      while (stop < end && stop - next < 10 && bytes[stop] !== 0x3b && (bytes[stop] === 0x23 || (bytes[stop]! >= 0x30 && bytes[stop]! <= 0x39) || ((bytes[stop]! | 0x20) >= 0x61 && (bytes[stop]! | 0x20) <= 0x7a))) stop++;
      if (stop >= end) return true;
      if (bytes[stop] !== 0x3b) return false;
      const name = bytes.toString("latin1", next, stop), number = /^#(?:x([0-9a-f]{1,8})|(\d{1,9}))$/i.exec(name);
      if (number) see(number[1] ? parseInt(number[1], 16) : Number(number[2]), stop + 1);
      else if (Object.hasOwn(NAMES, name)) see(NAMES[name]!.charCodeAt(0), stop + 1);
      if (name !== "amp") return false;
      next = stop + 1;
    }
  }
  return false;
}

/** The forms by the letter that they begin with. */
class Forms {
  private byFirst = new Map<number, Buffer[]>();
  constructor(forms: readonly Buffer[]) { for (const form of forms) this.byFirst.set(form[0]!, [...this.byFirst.get(form[0]!) ?? [], form]); }

  /** Looks through the bytes once. Answers them with stars in place of every key, and from where on
   * a key could go on after their end. What is written out in two ways at once is followed both ways. */
  look(bytes: Buffer): { bytes: Buffer; open: number } {
    let out = bytes, open = bytes.byteLength;
    for (let at = 0; at < bytes.byteLength;) {
      let end = -1, more = false;
      const byte = bytes[at]!, cut = () => { more = true; };
      const from = (letter: number, next: number) => { for (const form of this.byFirst.get(letter) ?? NONE) end = Math.max(end, endOf(bytes, next, form, cut)); };
      if (byte !== PERCENT && byte !== BACKSLASH && byte !== AND && byte !== PLUS) from(byte, at + 1);
      else if (lettersAt(bytes, at, from)) more = true;
      if (more && at < open) open = at;
      if (end < 0) { at++; continue; }
      if (out === bytes) out = Buffer.from(bytes);
      out.fill("*", at, end);
      at = end;
    }
    return { bytes: out, open };
  }
}
const NONE: readonly Buffer[] = [];
/** Where `form` ends if its second letter begins at `from`, or -1. Calls `cut` when the bytes end before all of that is certain. */
function endOf(bytes: Buffer, from: number, form: Buffer, cut: () => void): number {
  let places = [from];
  for (let index = 1; index < form.byteLength; index++) {
    const letter = form[index]!, next: number[] = [];
    for (const at of places) {
      if (at >= bytes.byteLength) { cut(); continue; }
      const byte = bytes[at]!;
      if (byte === PERCENT || byte === BACKSLASH || byte === AND || byte === PLUS) { if (lettersAt(bytes, at, (one, after) => { if (one === letter && !next.includes(after)) next.push(after); })) cut(); }
      else if (byte === letter) next.push(at + 1);
    }
    if (next.length === 0) return -1;
    places = next;
  }
  return Math.max(...places);
}

/** Puts stars in place of a key. As many as it had letters, so that sizes stay true. */
export function hide(bytes: Buffer, forms: readonly Buffer[]): Buffer { return new Forms(forms).look(bytes).bytes; }

/** The same for a stream. It holds back only what could be the start of a key, so an answer that comes word by word still does. */
export class Hide extends Transform {
  private forms: Forms;
  private held: Buffer = Buffer.alloc(0);
  constructor(forms: readonly Buffer[]) { super(); this.forms = new Forms(forms); }
  override _transform(part: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const all = this.held.byteLength > 0 ? Buffer.concat([this.held, part]) : part, { bytes, open } = this.forms.look(all);
    // As it came, so that a key which begins later in there is still found whole.
    this.held = Buffer.from(all.subarray(open));
    done(null, bytes.subarray(0, open));
  }
  override _flush(done: TransformCallback): void { done(null, this.forms.look(this.held).bytes); }
}
