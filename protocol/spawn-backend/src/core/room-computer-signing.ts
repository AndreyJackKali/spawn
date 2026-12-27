import { COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, serverId } from "./room-computer.ts";

/** How SPAWN signs each request to a computer host, with Ed25519 over WebCrypto,
 * which a Worker and Node both have. The host holds only public keys, so a
 * stolen server can't speak as SPAWN to another one. */
export interface SignedHeaders {
  "spawn-key": string;
  "spawn-time": string;
  "spawn-once": string;
  /** The digest of the body, so that a host knows who asks before it reads one. */
  "spawn-body": string;
  "spawn-signature": string;
}
export interface SignedParts {
  server: string;
  method: string;
  /** Path and query, exactly as sent. */
  path: string;
  body: Uint8Array;
}
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ONCE = /^[A-Za-z0-9_-]{22,64}$/;
const encoder = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;
const own = (bytes: Uint8Array): Bytes => new Uint8Array(bytes);

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromBase64url = (value: string) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (letter) => letter.charCodeAt(0));

export const bodyDigest = async (body: Uint8Array): Promise<string> => base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", own(body))));
function signedBytes(parts: Omit<SignedParts, "body">, digest: string, key: string, time: string, once: string): Bytes {
  // Each part is on a line of its own, and none of them can hold a line break.
  const lines = [COMPUTER_SCHEMA, parts.server, parts.method, parts.path, digest, key, time, once];
  if (lines.some((line) => /[\r\n]/.test(line))) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "a line break in a signed part");
  return own(encoder.encode(lines.join("\n")));
}

export async function signRequest(parts: SignedParts, signer: { key_id: string; private_key: CryptoKey }, nowMs: number): Promise<SignedHeaders> {
  serverId(parts.server, "server");
  const time = String(nowMs), digest = await bodyDigest(parts.body), once = base64url(crypto.getRandomValues(new Uint8Array(18)));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", signer.private_key, signedBytes(parts, digest, signer.key_id, time, once)));
  return { "spawn-key": signer.key_id, "spawn-time": time, "spawn-once": once, "spawn-body": digest, "spawn-signature": base64url(signature) };
}

/** Public keys by their id. SPAWN can hold two at once, to change one without a gap. */
export type SigningKeys = ReadonlyMap<string, CryptoKey>;
export async function readSigningKeys(raw: Record<string, string>): Promise<SigningKeys> {
  const entries = Object.entries(raw);
  if (entries.length < 1 || entries.length > 2) throw new Error("give one or two signing keys");
  return new Map(await Promise.all(entries.map(async ([id, key]) => {
    if (!KEY_ID.test(id)) throw new Error("a signing key has no usable name");
    return [id, await crypto.subtle.importKey("raw", fromBase64url(key), "Ed25519", false, ["verify"])] as const;
  })));
}

/** Refuses anything that isn't signed by SPAWN for this server, or is too old.
 * It answers the one-use number, which the caller has to refuse if it was seen
 * before. That comes last, so that nobody else can use a number up. The body
 * isn't needed for this: a host reads it only after this said who asks, and
 * then compares it with the digest that is answered here. */
export async function verifyRequest(parts: Omit<SignedParts, "body">, headers: { get(name: string): string | null }, keys: SigningKeys, nowMs: number): Promise<{ once: string; until_ms: number; body: string }> {
  const refuse = (detail: string): never => { throw new ComputerRefusal("COMPUTER_REQUEST_UNSIGNED", detail); };
  const id = headers.get("spawn-key") ?? "", time = headers.get("spawn-time") ?? "", once = headers.get("spawn-once") ?? "", body = headers.get("spawn-body") ?? "", signature = headers.get("spawn-signature") ?? "";
  const key = KEY_ID.test(id) ? keys.get(id) : undefined;
  if (!key) return refuse("no such key");
  if (!/^\d{13}$/.test(time) || !ONCE.test(once) || !/^[A-Za-z0-9_-]{43}$/.test(body) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return refuse("a header has another form");
  if (!(await crypto.subtle.verify("Ed25519", key, fromBase64url(signature), signedBytes(parts, body, id, time, once)))) return refuse("the signature is of something else");
  const age = nowMs - Number(time), most = COMPUTER_LIMITS.requestAgeSeconds * 1000;
  if (age > most || age < -most) return refuse("too old, or from the future");
  return { once, until_ms: Number(time) + most, body };
}
