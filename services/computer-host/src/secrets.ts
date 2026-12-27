import { posix } from "node:path";
import { SECRET_PATTERNS, hasCredentialUserinfo, labelledKey } from "../../../protocol/spawn-backend/src/secret-patterns.mjs";

/** Looks for keys in files that an owner wants to publish. It finds what is
 * written as keys usually are. A key that was packed, encrypted or taken apart
 * isn't found, so an owner sees every file by name before anything is published. */

/** What the shared list leaves to its callers. */
const MORE: readonly RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  // A label for a secret, with a value that has small and large letters and digits, or many of two of them.
  /(?:secret|token|passw(?:or)?d|passphrase|api_?key|access_?key|private_?key|credential)[a-z0-9_-]{0,40}["']?\s{0,4}[:=]\s{0,4}["']?(?=[^\s"']{0,80}[0-9])(?=[^\s"']{0,80}[A-Za-z])(?!(?:process|os|env|config|import|require|settings|self|this)\b)[A-Za-z0-9+/=_~!@#%^&*-]{12,}/i,
];
/** Files that are there to hold keys. An example of one may be published. */
const FOR_KEYS = /^(?:\.env(?:\..+)?|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx|jks|keystore|kdbx)|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|credentials|credentials\.json|service-account.*\.json|known_hosts|authorized_keys)$/i;
const EXAMPLE = /(?:^|[._-])(?:example|sample|template|dist|defaults?)(?:$|[._-])/i;
const FOLDERS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gcloud"]);

export function isForKeys(path: string): boolean {
  const name = posix.basename(path), folders = posix.dirname(path).split("/");
  if (folders.some((folder, at) => FOLDERS.has(folder) || FOLDERS.has(folders.slice(at, at + 2).join("/")))) return true;
  return FOR_KEYS.test(name) && !EXAMPLE.test(name);
}
export const looksLikeKey = (text: string): boolean =>
  SECRET_PATTERNS.some((pattern) => pattern.test(text)) || MORE.some((pattern) => pattern.test(text)) || labelledKey(text) !== null || hasCredentialUserinfo(text);

/** Longer than any key that the patterns know. */
const OVERLAP = 8 * 1024;
const WINDOW = 128 * 1024;

/** Goes through one file as it comes, in windows that overlap, and lets others have a turn in between. */
export class KeySearch {
  found = false;
  /** False once it is clear that this is no text. */
  text = true;
  private held: Uint8Array[] = [];
  private size = 0;
  async see(part: Uint8Array): Promise<void> {
    for (let at = 0; at < part.byteLength; at += WINDOW) {
      const piece = part.subarray(at, at + WINDOW);
      this.held.push(piece); this.size += piece.byteLength;
      if (this.size >= WINDOW + OVERLAP) await this.look(OVERLAP);
    }
  }
  async end(): Promise<void> { await this.look(0); }
  private async look(keep: number): Promise<void> {
    const all = Buffer.concat(this.held, this.size);
    // One letter to a byte, so nothing is lost whatever the file is. In text with two bytes to a letter every other one is empty.
    const text = all.toString("latin1");
    if (text.includes("\0")) this.text = false;
    this.found ||= looksLikeKey(this.text ? text : text.replaceAll("\0", ""));
    const rest = Buffer.from(all.subarray(all.byteLength - Math.min(keep, all.byteLength)));
    this.held = [rest]; this.size = rest.byteLength;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
