import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CONFORMANCE, type Bench } from "./conformance.ts";
import { VirtaxProvider, type VirtaxClient } from "./providers/virtax.ts";
import { COMPUTER_LABEL } from "./providers/virtax-labels.ts";
import { TRIAL_LABEL, clearTrials, serverBench } from "./testing/server-bench.ts";
import { FileToolsets } from "./toolsets.ts";

/** Runs the conformance suite on a real server: before its first room, and
 * before a new version of virtax. Every line it writes is one JSON object.
 *
 * Run it while the host is stopped, on a server without any computers. */
export async function qualify(client: VirtaxClient, options: { image: string; only?: string; bench?: () => Partial<Parameters<typeof serverBench>[1]>; say?: (line: Record<string, unknown>) => void }): Promise<boolean> {
  const say = options.say ?? ((line) => process.stdout.write(`${JSON.stringify(line)}\n`));
  const foreign = async () => (await Promise.all([client.machine.list(), client.disk.list({ frozen: false })])).flat().filter((one) => one.labels?.[COMPUTER_LABEL] !== undefined && one.labels[TRIAL_LABEL] === undefined).length;
  if (await foreign() > 0) throw new Error("this server has computers. The suite runs only where there are none");
  say({ what: "server", at: new Date().toISOString(), ...await new VirtaxProvider(client).version(), image: options.image, cleared: await clearTrials(client) });
  const cases = CONFORMANCE.filter((one) => !options.only || one.name.includes(options.only));
  let passed = 0;
  for (const one of cases) {
    const from = performance.now();
    let open: Bench | null = null, failed: string | null = null;
    const close = async () => { const bench = open; open = null; await bench?.close(); };
    try { await one.run(async () => { await close(); return (open = serverBench(client, { image: options.image, ...options.bench?.() })); }); } catch (error) { failed = error instanceof Error ? error.message : String(error); }
    try { await close(); } catch (error) { failed ??= error instanceof Error ? error.message : String(error); }
    if (failed === null) passed++;
    say({ case: one.name, passed: failed === null, ms: Math.round(performance.now() - from), ...(failed === null ? {} : { failed }) });
  }
  say({ what: "summary", passed, of: cases.length });
  return cases.length > 0 && passed === cases.length;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { endpoint: { type: "string" }, "api-key-file": { type: "string" }, toolsets: { type: "string" }, only: { type: "string" } } });
  if (!values.endpoint || !values["api-key-file"] || !values.toolsets) { console.error("usage: node src/qualify.ts --endpoint <address> --api-key-file … --toolsets … [--only <part of a case's name>]"); process.exit(2); }
  const set = new FileToolsets(values.toolsets).current()[0];
  if (!set) throw new Error("no reviewed tool set in the folder");
  const { connect } = await import("virtax"), client = await connect({ endpoint: values.endpoint, apiKey: readFileSync(values["api-key-file"], "utf8").trim() });
  try { if (!await qualify(client, { image: set.image, ...(values.only ? { only: values.only } : {}) })) process.exitCode = 1; } finally { await client.close(); }
}
