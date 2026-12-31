import { identityDisguise } from './name-disguise.js';
import type { PublicMetadata } from './types.js';
export class LaunchError extends Error { constructor(public readonly code: string) { super(code); this.name = 'LaunchError'; } }
export function requireCondition(condition: unknown, code: string): asserts condition { if (!condition) throw new LaunchError(code); }
export function isRecord(value: unknown): value is Record<string, unknown> {
  try { return value !== null && typeof value === 'object' && !Array.isArray(value); } catch { return false; }
}
export function cloneStructured<T>(value: T, code: string): T {
  try { return structuredClone(value); } catch { throw new LaunchError(code); }
}
// TextEncoder, and so the on-chain borsh string, writes a lone surrogate as U+FFFD.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// Unicode RGI flag tag sequences (UTS #51, Annex C). Explicit strings keep
// the SDK's ES2022/browser target; Unicode-set /v regexes require ES2024.
const SUBDIVISION_FLAGS = ['gbeng', 'gbsct', 'gbwls'].map(region =>
  '\u{1f3f4}' + [...region].map(char => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join('') + '\u{e007f}');

export function validateText(value: unknown, maxBytes: number, code: string, { zeroWidth = 'refuse', allowLoneSurrogate = false, allowPrivateUse = false }: { zeroWidth?: 'refuse' | 'visible' | 'stored'; allowLoneSurrogate?: boolean; allowPrivateUse?: boolean } = {}): asserts value is string {
  // Private-use characters (category Co) have no agreed glyph: they need a
  // separately agreed font mapping the token page and wallets do not carry,
  // so a name carrying one renders blank or as a box there and distinct
  // names collapse to the same display. Same rule mods/check.mjs applies
  // to catalogue text. Fresh names/ids only: stored/visible free text keeps
  // its original grammar. A historical launch/receipt may opt into only
  // this compatibility exception; all other text, size and identity guards
  // still apply. Never use it for new launch signing or public metadata.
  requireCondition(typeof value !== 'string' || zeroWidth !== 'refuse' || allowPrivateUse === true || !/\p{Co}/u.test(value), code);
  // Zero-width format characters are invisible, and trim() does not remove
  // U+200B, so a name of only U+200B passes the non-empty check above yet
  // displays blank; U+2060 and U+FEFF likewise let distinct names render as
  // the same name. Same gap mods/check.mjs fixed for mod names (#1046).
  // (U+200C/U+200D stay allowed: real scripts and emoji sequences need them.)
  // Free text (a proposal reason) is not a name: Thai, Khmer or Japanese
  // prose carries U+200B word breaks. 'visible' allows them in new free text
  // as long as visible text remains, like a mod description (mods/check.mjs).
// The strip must cover the whole blank-rendering set (default-ignorable
  // format characters plus the blank fillers, as requireVisibleText does)
  // and the interlinear annotation anchors U+FFF9-U+FFFB and Egyptian
  // hieroglyph format controls U+13430-U+1343F, none of which trim() removes:
  // a reason made only of them would otherwise pass as "visible text".
  // Other Cf format controls outside Default_Ignorable (U+0600, U+06DD,
  // U+070F, U+0890) are the same: \p{Cf} strips them from the copy too,
  // while one embedded in visible prose still passes.
  // 'stored' re-reads text written before this rule existed (#1048): it
  // applies the old rule unchanged, so an entry the old writer stored, even
  // one of only U+200B, never makes its whole ledger unreadable.
  const zeroWidthOk = typeof value === 'string' && (
    zeroWidth === 'stored' ? true
      : zeroWidth === 'visible' ? value.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0\ufff9-\ufffb\u{13430}-\u{1343f}]/gu, '').trim().length > 0
    : !/[\u200b\u2060\ufeff]/u.test(value));
  // U+2028/U+2029 are line/paragraph separators (Zl/Zp), not controls or
  // format characters, so the regex below let them through: a new token
  // name like "Neon\u2028Karaoke" rendered on two lines on the token page
  // and in wallets, the single-line display spoof mods/check.mjs refuses
  // for mod names. New single-line text only ('refuse' mode): 'stored'
  // re-reads and 'visible' free text keep the old rule.
  // Complete subdivision flag emoji contain tag format characters that
  // are essential to their visible identity. Exempt recognized sequences
  // in the validation copy, while refusing stray/incomplete invisible tags.
  const formatOk = typeof value === 'string' && (
    zeroWidth !== 'refuse' || !/(?![\u200c\u200d])\p{Cf}/u.test(
      SUBDIVISION_FLAGS.reduce((text, flag) => text.replaceAll(flag, ''), value),
    ));
  const lineSeparatorOk = typeof value === 'string' && (
    zeroWidth !== 'refuse' || !/[\u2028\u2029]/u.test(value));
  requireCondition(typeof value === 'string' && value.length > 0 && value === value.trim() && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) && zeroWidthOk && formatOk && lineSeparatorOk && (zeroWidth === 'stored' || !/\p{Noncharacter_Code_Point}/u.test(value)) && (allowLoneSurrogate === true || !LONE_SURROGATE.test(value)) && new TextEncoder().encode(value).length <= maxBytes, code);
}
// U+200C/U+200D and the other default-ignorable format characters render as
// nothing on their own, as do the blank fillers outside that property
// (U+2800 Braille blank, U+115F/U+3164/U+FFA0 Hangul fillers): a token name
// or symbol made only of them passes validateText yet displays blank on the
// token page and in wallets. Strip them from a validation copy only, so
// joiners inside visible text (emoji sequences, Persian and Arabic shaping)
// keep working. Same rule as mods/check.mjs (#1314). New writes only:
// validatePreparedLaunch re-reads stored launches and keeps the old rule.
// U+FFF9-U+FFFB (interlinear annotation anchors) and U+13430-U+1343F
// (Egyptian hieroglyph format controls) are Cf but NOT Default_Ignorable,
// so they survived this strip set: a description made only of them passed
// requireVisibleText yet displays blank. Same gap mods/check.mjs and
// backrooms/check.mjs closed for their visible-text rules.
// Mn/Me combining marks are the same: a lone mark (U+0301, U+20D0) has no
// base character to render on, so a name, symbol or description made only
// of marks passed requireVisibleText yet displays blank. The remaining
// Cf format controls outside Default_Ignorable (U+0600, U+06DD, U+070F,
// U+0890) likewise survived: a description of only them passed too, so
// \p{Cf} joins the strip set (embedded in visible text it still passes).
// Stripping marks
// from the validation copy leaves the base letters of real text standing,
// the lone-mark rule backrooms/check.mjs and the clipper caption guard
// apply.
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0\ufff9-\ufffb\u{13430}-\u{1343f}]/gu;
export function requireVisibleText(value: string, code: string): void {
  requireCondition(value.replace(BLANK_RENDERING, '').trim().length > 0, code);
}
/** Syntactic public URL gate. Storage must separately verify public DNS, content type, immutability and fetchability. */
/** For a name or id being chosen now: refuses look-alike letters and hidden
 * characters. Anything copied or re-read from an existing launch, receipt or
 * economy must skip this, so records written before the rule keep working. */
export function requirePlainName(value: string, code: string): void {
  requireCondition(identityDisguise(value) === null, code);
}
export function validatePublicHttps(value: unknown, maxBytes = 2048): asserts value is string {
  const host = validatedLaunchHost(value, maxBytes, true);
  // WHATWG parsing resolves dot segments before any fetcher sees the URL, so
  // a stored URI naming /public/../private.json (or its %2e spellings) is
  // fetched as /private.json: the resource reviewed is not the resource
  // retrieved, the same stored-vs-checked gap the percent-authority refusal
  // closes for the host. New writes only, like .example: stored launch/receipt
  // reconstruction keeps the old rule. Dotted filenames stay valid.
  const rawPath = (value as string).replace(/^https:\/\/[^/]*/i, '');
  requireCondition(!rawPath.split('/').some(segment => {
    const decoded = segment.replace(/%2e/gi, '.');
    return decoded === '.' || decoded === '..';
  }), 'INVALID_PUBLIC_URL');
  // RFC 2606 reserves the .example TLD. Second-level names such as example.com remain valid.
  requireCondition(!host.endsWith('.example'), 'INVALID_PUBLIC_URL');
  // Delegated TLDs are letters only (ccTLD/gTLD) or xn-- punycode for IDN
  // TLDs, so a one-character final label, or one carrying a digit or a
  // hyphen outside the xn-- prefix (example.x, example.c0m, example.co-m),
  // names a TLD that cannot exist: it can never resolve publicly or carry
  // a publicly trusted certificate, exactly like the .example names above.
  // New writes only, like .example: stored launch/receipt reconstruction
  // keeps the old rule. Digit-bearing subdomains stay valid.
  requireCondition(/^(?:[a-z]{2,}|xn--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/.test(host.split('.').at(-1)!), 'INVALID_PUBLIC_URL');
}

// Only for reconstructing a previously prepared creation during receipt verification.
// Before the .example rule, these launches still had to pass all other host checks.
export function validateStoredLaunchUri(value: unknown): void {
  validatedLaunchHost(value, 200);
}

function validatedLaunchHost(value: unknown, maxBytes: number, refusePercentAuthority = false): string {
  const host = validatedHttpsHost(value, maxBytes, refusePercentAuthority);
  // Special-use .onion (RFC 7686) and .alt (RFC 9476) names are never public DNS names.
  requireCondition(!host.endsWith('.onion') && !host.endsWith('.alt'), 'INVALID_PUBLIC_URL');
  return host;
}

// The pre-#1496 writer could record these suffixes. This check is for comparing
// an existing finalized receipt only. It never authorizes a new link or fetch.
export function validateStoredReceiptUri(value: unknown): void {
  validatedHttpsHost(value, 200);
}

function validatedHttpsHost(value: unknown, maxBytes: number, refusePercentAuthority = false): string {
  validateText(value, maxBytes, 'INVALID_URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new LaunchError('INVALID_URL'); }
  const authority = value.replace(/[\t\n\r]/g, '').replace(/^[^:]*:[/\\]*/, '').split(/[/?#\\]/, 1)[0]!;
  // A trailing dot is the same DNS name (WHATWG keeps it on domain names but
  // strips it on IPv4), so normalize it away before the public-host checks;
  // otherwise `https://localhost./x` slips past the reserved-name list.
  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  // WHATWG percent-decodes the host before the checks below (`%65xample.com`
  // and `assets%2eexample.org` both parse to a plain dotted name, and `%2e`
  // can even supply a label separator), so a new stored URI would not be the
  // host that was checked, and a fetcher that does not decode the authority
  // cannot resolve it. Refuse a percent in the authority for new writes
  // only; stored launch/receipt reconstruction keeps the old rule, and
  // percent-escapes in the path stay allowed.
  requireCondition(url.protocol === 'https:' && /^https:\/\/[^/\\]/i.test(value) && !value.includes('\\') && !url.username && !url.password && !authority.includes('@')
    && (!refusePercentAuthority || !authority.includes('%'))
    && !url.hash && !url.search && !value.includes('?') && !value.includes('#')
    // WHATWG parsing percent-encodes space/<> and non-ASCII, and keeps malformed percent escapes,
    // so the stored string would not be the checked URL. Require the raw form well-formed.
    && !/[^\u0000-\u007F]/.test(value) && !/[\s<>"`{}|^[\]]/.test(value) && !/%(?![0-9A-Fa-f]{2})/.test(value)
    && !host.includes(':') && host.length <= 253 && host.includes('.')
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && !/^(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+)){0,3}$/.test(host)
    // Same private-network suffixes the clipper import policy refuses (_BLOCKED_SUFFIXES), plus the RFC 6761 test names.
    && !['localhost','local','internal','lan','home','corp','intranet','arpa','test','invalid'].some(s => host === s || host.endsWith(`.${s}`))
    && (!url.port || url.port === '443'), 'INVALID_PUBLIC_URL');
  return host;
}
export function validatePublicMetadata(value: unknown): PublicMetadata {
  let isObj: boolean;
  let proto: unknown;
  let ownKeys: (string | symbol)[];
  try {
    isObj = value !== null && typeof value === 'object' && !Array.isArray(value);
    proto = isObj ? Object.getPrototypeOf(value) : null;
  } catch {
    throw new LaunchError('INVALID_METADATA');
  }
  requireCondition(isObj && (proto === Object.prototype || proto === null), 'INVALID_METADATA');
  const fields = new Set(['name','symbol','description','image','showName','createdOn','website']);
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    throw new LaunchError('INVALID_METADATA');
  }
  for (const key of ownKeys) {
    requireCondition(typeof key === 'string' && fields.has(key), 'PRIVATE_OR_UNKNOWN_METADATA_FIELD');
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new LaunchError('INVALID_METADATA');
    }
    requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'INVALID_METADATA');
    snapshot[key] = descriptor.value;
  }
  const { name, symbol, description, image, showName, createdOn, website } = snapshot;
  validateText(name,32,'INVALID_NAME'); validateText(symbol,13,'INVALID_SYMBOL');
  requireVisibleText(name,'INVALID_NAME'); requireVisibleText(symbol,'INVALID_SYMBOL');
  requirePlainName(name,'INVALID_NAME'); requirePlainName(symbol,'INVALID_SYMBOL');
  // Descriptions may contain tabs and newlines for ordinary multiline prose.
  requireCondition(typeof description === 'string' && !LONE_SURROGATE.test(description) && new TextEncoder().encode(description).length <= 2048
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(description) && !/[\p{Co}\p{Noncharacter_Code_Point}]/u.test(description), 'INVALID_DESCRIPTION');
  requireVisibleText(description,'INVALID_DESCRIPTION');
  validatePublicHttps(image); validatePublicHttps(createdOn);
  if (website !== undefined) validatePublicHttps(website);
  requireCondition(typeof showName === 'boolean', 'INVALID_METADATA');
  const normalized: Record<string, unknown> = {
    name, symbol, description,
    image, showName, createdOn,
    ...(website !== undefined ? { website } : {}),
  };
  return Object.freeze(normalized) as unknown as PublicMetadata;
}
// A shared-object DAG re-expands at every reference (seen only fences
// cycles), so a few dozen doubling levels would build a hundreds-of-
// megabytes string before any hash comparison can refuse the input.
// Bound the total values visited, as the disclosure snapshot does; every
// launch/economy value hashed here is orders of magnitude smaller. Node
// count alone does not bound the output either: an array repeating one
// long string visits few nodes but expands to the string length times
// the repeat count, so charge string and key characters against a
// second budget before materializing the expansion. Charge the encoded
// form, not the raw length: a control character encodes as six
// characters (\u0000), so raw charging let an escaped payload
// materialize roughly six times the budget, and a number leaf encodes
// to up to 16 characters while visiting one node.
// The separators are output too: an array of 90,000 nine-character strings
// charges 990,000 for its elements but materializes 1,080,001 characters
// once the brackets and commas are counted, so each container charges its
// own brackets/braces and commas before serializing any child.
// Neither budget bounds
// nesting depth: a value nested tens of thousands of levels deep stays
// within both while recursing until the stack overflows with an uncaught
// RangeError instead of the typed refusal below, so cap depth as the
// backroom-runtime canonicalizer does; hashed launch/economy values are
// only a few levels deep.
// Encoded JSON string length (quotes included) without materializing the
// escaped form first, as agents/backroom-runtime's canonicalJson counts it.
function jsonStringLength(value: string): number {
  let length = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 ||
        code === 0x0a || code === 0x0c || code === 0x0d) length += 2;
    else if (code < 0x20) length += 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { length += 2; i++; }
      else length += 6; // a lone surrogate encodes as \udXXX
    } else if (code >= 0xdc00 && code <= 0xdfff) length += 6;
    else length += 1;
  }
  return length;
}
const CANONICAL_NODE_BUDGET = 200_000;
const CANONICAL_CHAR_BUDGET = 1_000_000;
const CANONICAL_DEPTH_BUDGET = 32;
function serializeCanonical(value: unknown, seen: Set<object>, budget: { nodes: number; chars: number }, depth: number): string {
  requireCondition(depth <= CANONICAL_DEPTH_BUDGET && --budget.nodes >= 0, 'NON_CANONICAL_VALUE');
  if (typeof value === 'string') {
    budget.chars -= jsonStringLength(value);
    requireCondition(budget.chars >= 0, 'NON_CANONICAL_VALUE');
    return JSON.stringify(value);
  }
  if (value === null || typeof value === 'boolean') {
    const encoded = JSON.stringify(value);
    budget.chars -= encoded.length;
    requireCondition(budget.chars >= 0, 'NON_CANONICAL_VALUE');
    return encoded;
  }
  if (typeof value === 'number') {
    requireCondition(Number.isSafeInteger(value) && !Object.is(value, -0), 'NON_CANONICAL_NUMBER');
    const encoded = JSON.stringify(value);
    budget.chars -= encoded.length;
    requireCondition(budget.chars >= 0, 'NON_CANONICAL_VALUE');
    return encoded;
  }
  requireCondition(typeof value === 'object' && !seen.has(value), 'NON_CANONICAL_VALUE');
  seen.add(value);
  try {
    let isArr: boolean;
    try {
      isArr = Array.isArray(value);
    } catch {
      throw new LaunchError('NON_CANONICAL_VALUE');
    }
    if (isArr) {
      let arrayKeys: (string | symbol)[];
      let arrayLen: number;
      try {
        arrayLen = (value as unknown[]).length;
        arrayKeys = Reflect.ownKeys(value);
      } catch {
        throw new LaunchError('NON_CANONICAL_VALUE');
      }
      requireCondition(arrayKeys.length === arrayLen + 1, 'NON_CANONICAL_VALUE');
      budget.chars -= 2 + Math.max(0, arrayLen - 1); // brackets and commas
      requireCondition(budget.chars >= 0, 'NON_CANONICAL_VALUE');
      const items: string[] = [];
      for (let i = 0; i < arrayLen; i++) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(value, i);
        } catch {
          throw new LaunchError('NON_CANONICAL_VALUE');
        }
        requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'NON_CANONICAL_VALUE');
        items.push(serializeCanonical(descriptor.value, seen, budget, depth + 1));
      }
      return `[${items.join(',')}]`;
    }
    let ownKeys: (string | symbol)[];
    let plain = false;
    try {
      const proto: unknown = Object.getPrototypeOf(value);
      // A plain object from another realm carries that realm's
      // Object.prototype (whose own prototype is null), and a
      // null-prototype object is plain JSON data too; both serialize by
      // their own enumerable data fields below, like local plain objects.
      // Class, Date and Map prototypes chain to a non-null
      // Object.prototype and stay refused.
      plain = proto === Object.prototype || proto === null ||
        Object.getPrototypeOf(proto as object) === null;
      ownKeys = plain ? Reflect.ownKeys(value) : [];
    } catch {
      throw new LaunchError('NON_CANONICAL_VALUE');
    }
    requireCondition(plain, 'NON_CANONICAL_VALUE');
    const entries: [string, unknown][] = [];
    for (const key of ownKeys) {
      requireCondition(typeof key === 'string', 'NON_CANONICAL_VALUE');
      budget.chars -= jsonStringLength(key) + 1; // encoded key plus its colon
      requireCondition(budget.chars >= 0, 'NON_CANONICAL_VALUE');
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        throw new LaunchError('NON_CANONICAL_VALUE');
      }
      requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'NON_CANONICAL_VALUE');
      entries.push([key, descriptor.value]);
    }
    budget.chars -= 2 + Math.max(0, entries.length - 1); // braces and commas
    requireCondition(budget.chars >= 0, 'NON_CANONICAL_VALUE');
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${serializeCanonical(entryValue, seen, budget, depth + 1)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>(), { nodes: CANONICAL_NODE_BUDGET, chars: CANONICAL_CHAR_BUDGET }, 0);
}
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
const typedArrayToStringTag = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  Symbol.toStringTag,
)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  'length',
)!.get!;
const typedArraySet = typedArrayProto.set;

export async function sha256(value: string | Uint8Array): Promise<string> {
  let bytes: Uint8Array<ArrayBuffer>;
  if (typeof value === 'string') {
    // TextEncoder writes a lone surrogate as U+FFFD, so distinct strings
    // (for example "\uD800" and "\uFFFD") would hash alike. Refuse text
    // with no UTF-8 encoding, as validateText does, instead of silently
    // colliding two different inputs onto one digest.
    if (LONE_SURROGATE.test(value)) throw new LaunchError('INVALID_HASH_INPUT');
    bytes = new TextEncoder().encode(value);
  } else {
    try {
      if (typedArrayToStringTag.call(value) !== 'Uint8Array') throw new TypeError();
      const length = typedArrayLength.call(value) as number;
      bytes = new Uint8Array(new ArrayBuffer(length));
      typedArraySet.call(bytes, value);
    } catch {
      throw new LaunchError('INVALID_HASH_INPUT');
    }
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256',bytes);
  return `sha256:${Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('')}`;
}
