/** Keys that the shared list lets through on purpose. A Solana signature has the
 * form of a secret key, a transaction's hash that of an Ethereum key, and a seed
 * phrase is only words. A document may hold the first two. What a computer shows
 * or passes on can do without them, so here the doubt goes the other way. */

/** 64 bytes in base58: a Solana secret key, or a signature. */
const BASE58 = /(?<![A-Za-z0-9+/_-])(?=[1-9A-HJ-NP-Za-km-z]{0,87}[0-9])(?=[1-9A-HJ-NP-Za-km-z]{0,87}[a-z])(?=[1-9A-HJ-NP-Za-km-z]{0,87}[A-Z])[1-9A-HJ-NP-Za-km-z]{85,88}(?![A-Za-z0-9+/=_-])/;
const HEX = /(?<![A-Za-z0-9])0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/;
/** A Bitcoin key as wallets give it out. */
const WIF = /(?<![A-Za-z0-9+/_-])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51})(?![A-Za-z0-9+/=_-])/;
const PAYMENTS = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/;
/** `DB_PASS=…`, `"pass": "…"`. Not `PASS: a test`, and not a folder in `PWD=/…`. */
const PASS = /(?:[A-Za-z0-9]_(?:pass|pw|pwd|pass_?phrase)["']?\s{0,4}[:=]|["']pass["']\s{0,4}:|(?<![A-Za-z0-9])(?:pass|pwd)=)\s{0,4}["']?(?![/\s"'])[^\s"']{6,}/i;
const SEED = /(?<![A-Za-z0-9])(?:seed|keypair|priv(?:ate)?(?:[ _-]?key)?|secret[ _-]?key)["']?\s{0,4}[:=]\s{0,4}["']?(?=[^\s"']{0,120}[A-Za-z])[A-Za-z0-9+/]{32,}/i;

/** Twelve words or more in a row, all small letters. The words that sentences
 * are made of and that no wallet uses end a row, so that prose seldom is one. */
const WORD = "[\"'`]?(?!(?:the|and|are|was|for|with|from|not|but|has|were|which|their)(?![a-z]))[a-z]{3,8}(?![A-Za-z0-9_])[\"'`]?", NUMBER = "(?:\\d{1,2}[.):]?[ \\t]{1,3})?";
const PHRASE = new RegExp(`(?<![A-Za-z0-9_])${NUMBER}${WORD}(?:[ \\t,|]{1,6}${NUMBER}${WORD}){11}`);

/** Looks at one line. What runs over several is `walletKeyLines`. */
export const looksLikeWalletKey = (line: string): boolean => [BASE58, HEX, WIF, PAYMENTS, PASS, SEED, PHRASE].some((pattern) => pattern.test(line)) || bytesOfKey(line);

/** The 64 or 32 numbers of a key file, such as a Solana `id.json`. */
function bytesOfKey(text: string): boolean {
  for (const [row] of text.matchAll(/(?<![\d.])\d{1,3}(?:\s{0,40},\s{0,40}\d{1,3}){31,}(?![\d.])/g)) if (keyNumbers(row.split(",").map(Number))) return true;
  return false;
}
/** Bytes that came by chance: none is over 255, and many are large. A table of scores has no such row. */
const keyNumbers = (all: readonly number[]) => {
  for (let from = 0; from + 32 <= all.length; from += 1) {
    const some = all.slice(from, from + 32);
    if (some.every((one) => one <= 255) && some.filter((one) => one > 99).length >= 10 && new Set(some).size >= 20) return true;
  }
  return false;
};

const NUMBERS = /^[\s[\]]*\d{1,3}(?:\s*,\s*\d{1,3})*\s*,?[\s\]]*$/, NUMBERED = /^\s*(?:\d{1,2}[.):]?\s{1,3}[a-z]{3,8}(?:\s{1,12}|$)){1,6}$/;
/** Lines that hold a key only together: a key file with a number on each line, and a phrase as wallets list it. */
export function walletKeyLines(lines: readonly string[]): Set<number> {
  const found = new Set<number>();
  const rows = (fits: RegExp, isKey: (text: string) => boolean) => {
    for (let from = 0; from < lines.length;) {
      let to = from;
      while (to < lines.length && lines[to]!.length <= 400 && fits.test(lines[to]!)) to += 1;
      if (to > from && isKey(lines.slice(from, to).join("\n"))) for (let at = from; at < to; at += 1) found.add(at);
      from = Math.max(to, from + 1);
    }
  };
  rows(NUMBERS, (text) => keyNumbers((text.match(/\d+/g) ?? []).map(Number)));
  rows(NUMBERED, (text) => {
    const all = [...text.matchAll(/(\d{1,2})[.):]?\s{1,3}[a-z]{3,8}/g)].map((one) => Number(one[1]));
    // A wallet may list them down the columns, so only the numbers have to be all there.
    const said = new Set(all);
    return Array.from({ length: 12 }, (_, at) => at + 1).every((number) => said.has(number));
  });
  return found;
}
