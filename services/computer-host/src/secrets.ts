import { posix } from "node:path";
import type { PackView, PackedFile } from "./contract.ts";
import { looksLikeKey } from "../../../protocol/spawn-backend/src/core/room-computer-secrets.ts";

export { looksLikeKey };

/** Looks for keys in files that an owner wants to publish. It finds what is
 * written as keys usually are. A key that was packed, encrypted or taken apart
 * isn't found, so an owner sees every file by name before anything is published. */

/** Files that are there to hold keys, or that programs write them into. An example of one may be published. */
const FOR_KEYS = new RegExp(`^(?:${[
  String.raw`\.env(?:\..+)?`, String.raw`.+\.env`, String.raw`\.envrc`, String.raw`\.dev\.vars(?:\..+)?`, "id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?", String.raw`.+\.(?:pem|key|p8|p12|pfx|ppk|jks|keystore|kdbx?|agekey|ovpn|tfstate|tfvars)`,
  String.raw`\.(?:netrc|pgpass|my\.cnf|npmrc|pypirc|git-credentials|htpasswd|s3cfg|boto|vault-token|terraformrc|dockercfg)`, String.raw`(?:.+[._-])?(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt|env|xml|properties|cfg|conf))?`,
  String.raw`service[-_]?account.*\.json`, String.raw`(?:.+[._-])?(?:keypair|wallet)s?\.(?:json|txt|dat|ya?ml|toml)`, "wallet", "known_hosts", "authorized_keys",
  String.raw`cookies?(?:\.(?:txt|json|sqlite|db))?`, String.raw`\.mcp\.json`, String.raw`auth\.json`, String.raw`settings\.local\.json`, String.raw`\.credentials\.json`, String.raw`\.(?:\w+_)?history`,
].join("|")})$`, "i");
/** Of a copy that an editor or a person left beside it, the first name counts. */
const LEFT_BESIDE = /(?:~|\.(?:bak|backup|old|orig|save|sw[a-p]|copy|tmp|\d{1,8}))+$/i;
const EXAMPLE = /(?:^|[._-])(?:example|sample|template|dist|defaults?)(?:$|[._-])/i;
const FOLDERS = new Set([".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".wrangler", ".terraform", ".password-store", ".config/gcloud", ".config/gh", ".config/solana", ".config/rclone", ".local/share/keyrings"]);

export function isForKeys(path: string): boolean {
  const name = posix.basename(path), folders = posix.dirname(path).toLowerCase().split("/");
  if (folders.some((folder, at) => FOLDERS.has(folder) || FOLDERS.has(folders.slice(at, at + 2).join("/")) || FOLDERS.has(folders.slice(at, at + 3).join("/")))) return true;
  return FOR_KEYS.test(name.replace(LEFT_BESIDE, "") || name) && !EXAMPLE.test(name);
}

const KINDS: readonly [PackedFile["kind"], RegExp][] = [
  ["log", /\.(?:log|out|trace)(?:\.\d+)?$/i],
  ["words", /(?:\.(?:md|mdx|txt|rst|adoc|org|tex|srt|vtt)|(?:^|\/)(?:readme|licen[cs]e|notice|authors|changelog|copying))$/i],
  ["settings", /(?:\.(?:json5?|jsonc|ya?ml|toml|ini|cfg|conf|config|properties|xml|plist|lock|env|example)|(?:^|\/)(?:dockerfile|makefile|procfile|\.[^/]+))$/i],
  ["data", /\.(?:csv|tsv|jsonl|ndjson|geojson|sql|parquet|sqlite3?|db|ics|vcf|eml|mbox)$/i],
];
const MEDIA = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|tiff?|heic|mp[34]|m4[av]|mov|webm|mkv|wav|ogg|flac|ttf|otf|woff2?|glb|gltf|obj|fbx|stl|blend|pdf|psd)$/i;
/** By its name, and by whether it is text at all. */
export function kindOf(path: string, text: boolean): PackedFile["kind"] {
  const known = KINDS.find(([, names]) => names.test(path))?.[0];
  if (!text) return known === "data" ? "data" : MEDIA.test(path) ? "media" : "other";
  return known ?? "code";
}

/** What isn't surely a key, and still nobody else's business if it is one. */
const NOTABLE: readonly [Exclude<PackView["look_at"][number]["holds"][number], "unread">, RegExp][] = [
  ["random", /(?<![A-Za-z0-9])(?=[A-Za-z0-9+_-]{0,80}\d)(?=[A-Za-z0-9+_-]{0,80}[A-Za-z])(?:[0-9a-fA-F]{40,}|(?=[A-Za-z0-9+_-]{0,80}[a-z])(?=[A-Za-z0-9+_-]{0,80}[A-Z])[A-Za-z0-9+_-]{40,})(?![A-Za-z0-9])/],
  ["words_in_a_row", /(?:\b[a-z]{3,8}[\s,"'`]{1,4}){12}/],
  ["email", /[A-Za-z0-9._%+-]{1,64}@(?!(?:[a-z0-9-]+\.)*(?:example|test|invalid|localhost)\b)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,24}\b/],
  ["home_folder", /(?:\/home\/(?!room\b)|\/Users\/(?!Shared\b)|[A-Z]:\\Users\\)[A-Za-z0-9._-]{2,}/],
];

/** Longer than any key that the patterns know. */
const OVERLAP = 8 * 1024;
const WINDOW = 128 * 1024;

/** Goes through one file as it comes, in windows that overlap, and lets others have a turn in between. */
export class KeySearch {
  found = false;
  /** False once it is clear that this is no text. */
  text = true;
  private notable = new Set<string>();
  /** What its owner should look at although no key was found. */
  get holds(): PackView["look_at"][number]["holds"] { return this.text ? NOTABLE.map(([what]) => what).filter((what) => this.notable.has(what)) : ["unread"]; }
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
    if (this.text) for (const [what, pattern] of NOTABLE) if (!this.notable.has(what) && pattern.test(text)) this.notable.add(what);
    this.found ||= looksLikeKey(this.text ? text : text.replaceAll("\0", ""));
    const rest = Buffer.from(all.subarray(all.byteLength - Math.min(keep, all.byteLength)));
    this.held = [rest]; this.size = rest.byteLength;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
