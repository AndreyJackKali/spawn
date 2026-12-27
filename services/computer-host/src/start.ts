import { readFileSync } from "node:fs";
import { readSettings, startHost, type HostSettings } from "./main.ts";
import { connectVirtax, type VirtaxOptions } from "./providers/virtax.ts";
import { FileToolsets } from "./toolsets.ts";

/** What a host on virtax needs besides its own settings. */
export interface StartSettings extends HostSettings {
  /** `api_key_file` holds virtax's API key and nothing else. */
  virtax: { endpoint: string; api_key_file: string };
  /** A folder of tool sets, one folder each with its `toolset.json`. */
  toolsets: string;
}
export function readStart(value: unknown): StartSettings {
  const given = readSettings(value) as Partial<StartSettings>;
  if (typeof given.virtax?.endpoint !== "string" || typeof given.virtax.api_key_file !== "string") throw new Error("settings: virtax needs endpoint and api_key_file");
  if (typeof given.toolsets !== "string") throw new Error("settings: toolsets needs a folder");
  return given as StartSettings;
}

/** The host with virtax behind it. It doesn't start on a version that the
 * adapter wasn't tested with, or without a tool set that a computer may get. */
export async function startOnVirtax(settings: StartSettings, options: VirtaxOptions = {}) {
  const toolsets = new FileToolsets(settings.toolsets);
  if (toolsets.current().length === 0) throw new Error("no reviewed tool set in the folder");
  const provider = await connectVirtax({ endpoint: settings.virtax.endpoint, api_key: readFileSync(settings.virtax.api_key_file, "utf8").trim(), ...options });
  try {
    const { version, supported } = await provider.version();
    if (!supported) throw new Error(`virtax ${version} was not tested with this host`);
    return await startHost(settings, provider, { toolsets });
  } catch (error) { await provider.close(); throw error; }
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) { console.error("usage: node src/start.ts <settings.json>"); process.exit(2); }
  const { stop } = await startOnVirtax(readStart(JSON.parse(readFileSync(file, "utf8"))));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void stop().then(() => process.exit(0)));
}
