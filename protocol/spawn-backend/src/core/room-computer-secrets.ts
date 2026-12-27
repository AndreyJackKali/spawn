import { SECRET_PATTERNS, hasCredentialUserinfo, labelledKey } from "../secret-patterns.mjs";
import { looksLikeWalletKey, walletKeyLines } from "./room-computer-wallet-keys.ts";

/** Whether a text holds what looks like a key. One search for everything that is
 * published for others to start with: files, their names and a recipe's own words.
 *
 * What it says no to never leaves. It only finds what is written as keys usually
 * are, so it is a net and no promise. In doubt it says yes: a hash that is taken
 * for a key costs its owner a moment, and a key that is taken for a hash is gone. */
export function looksLikeKey(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text)) || MORE.some((pattern) => pattern.test(text)) || hasLogin(text)
    // The shared search leaves out what stands right behind an equals sign.
    || labelledKey(text) !== null || (text.includes("=") && labelledKey(text.replaceAll("=", " ")) !== null)
    || hasLabel(text) || hasWalletKey(text) || hasPhrase(text) || hasPassword(text);
}

/** A name and a password in an address. The shared check gets each address alone,
 * from its slashes on: in a long run of letters and dashes it takes minutes to
 * look for what stands before them. */
const hasLogin = (text: string) => [...text.matchAll(/\/\/[^\s/?#]+/g)].some(([address]) => hasCredentialUserinfo(address));

/** What the shared list leaves to its callers. */
const MORE: readonly RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9])(?:sk|rk)_live_[A-Za-z0-9]{16,}/,
  /\bbearer\s{1,4}(?=[^\s"'`]{0,80}\d)[A-Za-z0-9._~+/=-]{20,}/i,
  /\bauthorization["']?\s{0,4}[:=]\s{0,4}["']?basic\s{1,4}[A-Za-z0-9+/=]{12,}/i,
  /[?&](?:api[-_]?key|key|(?:access[-_]|auth[-_]?)?token|auth|secret|sig|signature|x-amz-signature)=(?=[^\s"'&]{0,80}\d)[A-Za-z0-9_.~%-]{16,}/i,
];

/** A label for a secret, with a value that has letters and digits. */
const LABEL = /(secret|token|passw(?:or)?d|passphrase|api_?key|access_?key|private_?key|credential)([a-z0-9_-]{0,40})["']?\s{0,4}[:=]\s{0,4}(["']?)(?=[^\s"']{0,80}[0-9])(?=[^\s"']{0,80}[A-Za-z])(?!(?:process|os|env|config|import|require|settings|self|this)\b)([A-Za-z0-9+/=_~!@#%^&*-]{12,})(.?)/gis;
/** What people call a token can also be a coin, and its address is public. */
const ADDRESS = /^(?:0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{43,44})$/;
function hasLabel(text: string): boolean {
  for (const [, label, , quote, value, next] of text.matchAll(LABEL)) {
    // The name of something in a program, which is called or looked into.
    if (quote === "" && /^\w+$/.test(value!) && /[.([]/.test(next!)) continue;
    if (!(label!.toLowerCase() === "token" && ADDRESS.test(value!))) return true;
  }
  return false;
}

/* ------------------------------------------------------------ wallets -- */

/** The same search as for what a computer shows, with one difference. Files name
 * many transactions and hold examples of settings, and couldn't be published. So
 * what the line itself calls a hash or a signature is taken out first, and what
 * only stands where a password would. */
function hasWalletKey(text: string): boolean {
  const lines = text.split(/\r?\n/);
  return lines.some((line) => looksLikeWalletKey(withoutPublic(line))) || walletKeyLines(lines).size > 0;
}
const PASS = /(?:pass|pw|pwd|pass_?phrase)["']?\s{0,4}[:=]\s{0,4}["']?([^\s"']{6,})/gi;
const SECRET_WORD = /priv|secret|seed|wallet|keypair|mnemonic|\bkey\b|_key\b/i;
const PUBLIC_64 = /sig|tx|transaction|proof/i, PUBLIC_32 = /hash|tx|transaction|block|root|topic|digest|sha|commit|bytes32|sig|salt|selector|slot|proof|address|checksum|\bid\b/i;
function withoutPublic(line: string): string {
  const unless = (words: RegExp) => (one: string, at: number) => { const said = line.slice(Math.max(0, at - 80), at); return words.test(said) && !SECRET_WORD.test(said) ? "." : one; };
  // One after the other would move the places that `at` names, so both are found in one pass.
  return line.replace(/(?<![A-Za-z0-9+/_-])[1-9A-HJ-NP-Za-km-z]{85,88}(?![A-Za-z0-9+/=_-])|(?<![A-Za-z0-9])0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, (one: string, at: number) => unless(one.startsWith("0x") ? PUBLIC_32 : PUBLIC_64)(one, at))
    // A number that somebody chose, like 0x000…01.
    .replace(/0x(?=[0-9a-fA-F]*(?:0{8}|f{8}))[0-9a-fA-F]{64}/gi, ".").replace(PASS, (all: string, value: string) => (isValue(value) ? all : ".")).replace(NOT_IN_PHRASES, ".");
}

/** Words of three to eight letters that sentences are made of and that aren't in the list from which wallets take theirs. */
const NOT_IN_PHRASES = /\b(?:the|and|for|are|was|were|not|but|from|which|has|had|its|our|his|her|their|than|them|these|those|your|been|would|could|does|did|most|others|some|while|each|every|many|may|might|cannot|should|shall|via|per|after|both|here|how|who|whose|within|without|through|out|too|let|get|got|see|uses|using|makes|made|take|takes|gives|needs|having|being)\b/g;
const NAME = "(?:mnemonic|\\bseed|(?:seed|recovery|secret|backup|wallet)[ _-]?(?:phrase|words))";
const NAMED_PHRASE = new RegExp(`${NAME}[\\w -]{0,16}["'\`]?\\s{0,4}(?:[:=]|\\bis\\b)[\\s\\["'\`]{0,8}(?:1[.):]\\s{0,3})?[a-z]{3,8}(?:[\\s,"'\`]{1,8}(?:\\d{1,2}[.):]\\s{0,3})?[a-z]{3,8}){11,23}`, "i");
const HEADING = /mnemonic|seed|phrase|recovery|wallet|backup|words/i;
/** How many words a wallet gives out. */
const COUNTS = new Set([12, 15, 18, 21, 24]);
/** The words of a line that holds nothing but words of a wallet's length, all written alike. */
function onlyWords(line: string): string[] | null {
  const words = line.replace(/^\s*[-*]\s/, "").replace(/["'`,|[\]]/g, " ").trim().split(/\s+/);
  return [/^[a-z]{3,8}$/, /^[A-Z][a-z]{2,7}$/, /^[A-Z]{3,8}$/].some((form) => words.every((word) => form.test(word))) ? words.map((word) => word.toLowerCase()) : null;
}
function hasPhrase(text: string): boolean {
  if (NAMED_PHRASE.test(text)) return true;
  // Without numbers, on one line or in even rows. Many lists look like that, so either their number says it or what stands above them.
  let rows: string[][] = [], above = "";
  const isPhrase = (one: string[][], said: string): boolean => {
    const words = one.flat();
    // The heading can be a single word too, and then it is no part of the rows.
    if (one.length > 1 && one[0]!.length === 1 && !COUNTS.has(words.length) && HEADING.test(words[0]!)) return isPhrase(one.slice(1), words[0]!);
    return words.length >= 12 && (COUNTS.has(words.length) || HEADING.test(said)) && !words.some((word) => word.replace(NOT_IN_PHRASES, "") === "");
  };
  /** Rows of the same length belong together, and one shorter one that ends them. */
  const anyPhrase = () => {
    for (let from = 0, to = 0; from < rows.length; from = to) {
      while (to < rows.length && rows[to]!.length === rows[from]!.length) to++;
      const said = from > 0 ? rows[from - 1]!.join(" ") : above;
      if (isPhrase(rows.slice(from, to), said) || (to < rows.length && rows[to]!.length < rows[from]!.length && isPhrase(rows.slice(from, to + 1), said))) return true;
    }
    return false;
  };
  for (const line of [...text.split("\n"), "."]) {
    if (line.trim() === "") continue;
    const words = onlyWords(line);
    if (words !== null) { rows.push(words); continue; }
    if (anyPhrase()) return true;
    rows = []; above = line.slice(0, 200);
  }
  return false;
}

/* ---------------------------------------------------------- passwords -- */

/** Something that stands where a password would, or the name of where one is. */
const NO_VALUE = /^(?:your|my|the|some|change|replace|enter|insert|put|x{3,}|\*|\.{2,}|[<$%{[(/.~]|todo|example|sample|dummy|fake|foo|test|placeholder|passw|secret|token|key|none|null|nil|true|false|undefined|required|optional|string|text|hidden|https?:|file:|process|os\.|env\b|config|import|require|settings|self|this)/i;
const isValue = (value: string) => new Set(value).size > 3 && !NO_VALUE.test(value) && !/[({]|^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value) && !/^[\d.:]+$/.test(value) && !/(?:secret|passw(?:or)?d|token|_?key|schema|string|type|props)$/i.test(value);
function hasPassword(text: string): boolean {
  // As in a file of settings: NAME=value.
  for (const [, value] of text.matchAll(/^[ \t]*(?:export[ \t]+|set[ \t]+)?(?:[A-Z][A-Z0-9]*_)*(?:PASS(?:WORD|WD|PHRASE)?|PWD|SECRET|TOKEN|CREDENTIALS?|MNEMONIC|(?:API|PRIVATE|SECRET|ACCESS|AUTH|SIGNING|ENCRYPTION|MASTER|ROLE)_?KEY)\d*[ \t]*=[ \t]*["']?([^\s"'#;]{6,200})/gm)) if (isValue(value!)) return true;
  // In quotes, or alone at the end of a line.
  for (const [, , value] of text.matchAll(/(?:password|passwd|passphrase|pwd)["']?[ \t]{0,4}[:=][ \t]{0,4}(["'`])([^"'`\s]{8,200})\1/gi)) if (isValue(value!)) return true;
  for (const [, value] of text.matchAll(/(?:password|passwd|passphrase|pwd):[ \t]{1,4}([^\s"'#,;]{12,200})[ \t]*$/gim)) if (isValue(value!)) return true;
  return false;
}
