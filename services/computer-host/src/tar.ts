/** Writes a tar archive of plain files and folders, as `guest/copies.sh` unpacks it.
 * All of it belongs to the user `room`, whoever had it before. */
export interface TarEntry { path: string; folder: boolean; program: boolean; bytes: number }
/** The user `room` in every tool set. */
const ROOM = 1000;
const BLOCK = 512;

const MAX_OCTAL_12 = 0o77777777777;
const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0") + "\0";
function paxRecord(key: string, value: Buffer | string): Buffer {
  const field = Buffer.concat([Buffer.from(` ${key}=`), typeof value === "string" ? Buffer.from(value) : value, Buffer.from("\n")]);
  let length = field.byteLength + 1;
  while (String(length).length + field.byteLength !== length) length = String(length).length + field.byteLength;
  return Buffer.concat([Buffer.from(String(length)), field]);
}
function header(name: Buffer, about: { mode: number; bytes: number; seconds: number; type: "0" | "5" | "x" }): Buffer {
  const block = Buffer.alloc(BLOCK);
  name.copy(block, 0, 0, 100);
  block.write(octal(about.mode, 8), 100, "latin1");
  block.write(octal(ROOM, 8), 108, "latin1");
  block.write(octal(ROOM, 8), 116, "latin1");
  block.write(octal(about.bytes, 12), 124, "latin1");
  block.write(octal(about.seconds, 12), 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write(about.type, 156, "latin1");
  block.write("ustar\x0000", 257, "latin1");
  block.write("room", 265, "latin1");
  block.write("room", 297, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return block;
}
const filled = (bytes: number) => Buffer.alloc((BLOCK - (bytes % BLOCK)) % BLOCK);

/** What stands before the content of an entry. */
export function before(entry: TarEntry, seconds: number): Buffer {
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_OCTAL_12) throw new RangeError("tar seconds out of range");
  const bytes = entry.folder ? 0 : entry.bytes;
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("tar bytes out of range");
  const name = Buffer.from(`./${entry.path}${entry.folder ? "/" : ""}`);
  const largeSize = bytes > MAX_OCTAL_12;
  const about = { mode: entry.folder || entry.program ? 0o755 : 0o644, bytes: largeSize ? 0 : bytes, seconds, type: entry.folder ? ("5" as const) : ("0" as const) };
  const paxRecords: Buffer[] = [];
  if (name.byteLength >= 100) paxRecords.push(paxRecord("path", name));
  if (largeSize) paxRecords.push(paxRecord("size", String(bytes)));
  if (paxRecords.length === 0) return header(name, about);
  // Longer names or >= 8 GiB sizes go in front in a PAX extended header record.
  const record = Buffer.concat(paxRecords);
  return Buffer.concat([header(Buffer.from("./name"), { mode: 0o644, bytes: record.byteLength, seconds, type: "x" }), record, filled(record.byteLength), header(name.subarray(0, 99), about)]);
}
export const after = (bytes: number): Buffer => {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("tar bytes out of range");
  return filled(bytes);
};
export const END = Buffer.alloc(2 * BLOCK);
