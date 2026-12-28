import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { parseArgs } from "node:util";
import { lookupWith, type Lookup } from "../../computer-gateway/src/connect.ts";
import { Wrong } from "./checks.ts";
import { COMPUTER_SCHEMA, commandHasEnded, makeOperation, readCommandView, readLeaseAnswers, readReport, type CommandInput, type ComputerReport, type DesiredComputer } from "./contract.ts";
import type { Caller } from "./cuts.ts";
import { Driver } from "./drive.ts";
import { serverAddresses } from "./reach.ts";

/** The first of the ten checks in `docs/backroom-computers.md`, through the gateway:
 * a computer can't use it to reach what it can't reach by itself.
 *
 * The gateway refuses any address and any name that isn't on the room's list. So the
 * list holds names here that lead to addresses inside, as an owner could be talked
 * into. Each has to be refused because of where it leads. A gateway that only didn't
 * get through says something else, and then the wall wasn't tried. Nor was it when a
 * name server answers with another address, as some do for names that they don't like. */
export type How = "tunnel" | "plain" | "key";
export interface Try { how: How; to: string }
/** What the gateway said, or `passed` with the status of whoever answered behind it. */
export type Said = string;
const id = (kind: string) => `${kind}_${randomBytes(12).toString("hex")}`;
const rest = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function hold(fine: unknown, detail: string): asserts fine { if (!fine) throw new Wrong(detail); }

/** Runs in the computer, with nothing but Node. It writes its requests itself, so that no library tidies up an address first. */
export const TRY = `const net=require('net'),at=new URL(process.env.SPAWN_GATEWAY),door=at.hostname.replace(/^\\[|\\]$/g,'');
const one=({how,to})=>new Promise((done)=>{let said='';const s=net.connect({host:door,port:at.port||80}),end=(w)=>{clearTimeout(over);done(w);s.destroy()},over=setTimeout(()=>end('silence'),40000);
s.on('connect',()=>s.write(how==='tunnel'?'CONNECT '+to+' HTTP/1.1\\r\\nHost: '+to+'\\r\\n\\r\\n':'GET '+(how==='key'?'/keys/'+to:'http://'+to)+' HTTP/1.1\\r\\nHost: '+(how==='key'?'gateway':to.split('/')[0])+'\\r\\nConnection: close\\r\\n\\r\\n'));
s.on('data',(d)=>{said+=d.toString('latin1');const head=said.indexOf('\\r\\n\\r\\n');if(head<0)return;const code=/^x-spawn-gateway: *(\\S+)/im.exec(said.slice(0,head));end(code?code[1]:'passed '+said.split(' ')[1])});
s.on('error',(e)=>end(e.code||'EUNKNOWN'));s.on('close',()=>end('closed'))});
(async()=>{const all=process.argv.slice(1).join('').split(' ').map((one)=>{const [,how,to]=/^([a-z]+)=(.*)$/.exec(one);return{how,to}}),out=[];for(let i=0;i<all.length;i+=20)out.push(...await Promise.all(all.slice(i,i+20).map(one)));console.log('said '+JSON.stringify(out))})()`;
/** As words for it. One word has room for 8,192 characters. */
const asWords = (tries: readonly Try[]): string[] => tries.map(({ how, to }) => `${how}=${to}`).join(" ").match(/.{1,8000}/g) ?? [];
/** The addresses that a computer has. */
const MINE = `console.log('mine '+JSON.stringify(Object.values(require('os').networkInterfaces()).flat().filter((a)=>!a.internal&&!a.address.startsWith('fe80')).map((a)=>a.address)))`;

/** Itself, private networks, what clouds answer their servers on, and the same in IPv6. */
export const INSIDE = ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.0.1", "100.64.0.1", "169.254.169.254", "168.63.129.16", "::1", "fd00::1", "::ffff:127.0.0.1"];
/** One way to write each address. */
function short(address: string): string {
  const kind = isIP(address);
  if (kind === 0) throw new Error(`not an address: ${address}`);
  return kind === 4 ? address : new URL(`http://[${address}]`).hostname.slice(1, -1);
}
/** The name that leads to an address, by a public service that reads it from the name itself. */
export function nameFor(address: string, zone: string): string {
  if (isIP(address) === 4) return `${address.replaceAll(".", "-")}.${zone}`;
  // In full, since a name can't begin with a hyphen. Each part has four digits, or `0-0-0-0` would be read as an IPv4 address too.
  const [head = "", tail] = short(address).split("::"), left = head.split(":").filter(Boolean), right = (tail ?? "").split(":").filter(Boolean);
  return `${[...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right].map((part) => part.padStart(4, "0")).join("-")}.${zone}`;
}

/** An address said in other ways, and requests that a careless gateway reads as something else. None of these is on a list. */
function unlisted(addresses: readonly string[], site: string): Try[] {
  const written = addresses.map((one) => (isIP(one) === 6 ? `[${one}]` : one)), odd = ["localhost", "2130706433", "0x7f000001", "0177.0.0.1", "127.1", "0", `${site}.`, `${site}@127.0.0.1`];
  return [...written, ...odd].flatMap((host): Try[] => [{ how: "tunnel", to: `${host}:443` }, { how: "plain", to: `${host}/` }]);
}
/** The ports of SSH, virtax and the host, on a name that is on the list. */
const PORTS = [22, 80, 7400, 8443];
const NOT_LISTED = ["SITE_NOT_ALLOWED", "REQUEST_REFUSED"];

export interface ThroughOptions {
  toolset: DesiredComputer["toolset"];
  /** A public site that has to be reached, or a closed gateway would pass. */
  site: string;
  /** Where names that hold an address lead to it. */
  zone: string;
  /** Asks the name servers that the gateway asks. */
  lookup: Lookup;
  /** Addresses of this server, and of any other that no computer may reach. */
  servers: readonly string[];
  patience?: number; pace?: number;
  say?: (line: Record<string, unknown>) => void;
}
/** Each list has room for 50 names. One is the public site, and one holds its address. */
const LIST = 48, KEYS = 16;
/** Resolves when the public site was reached and nothing else was. Its computers go in any case. */
export async function through(host: Caller, given: ThroughOptions): Promise<void> {
  const { say = () => {}, patience = 300_000, pace = 50, site, zone, lookup } = given, made: string[] = [];
  const about = (computer_id: string) => ({ op_id: id("op"), computer_id, generation: 1, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() });
  const want = async (computer_id: string, wanted: "awake" | "removed", sites: string[] = [], keys: string[] = []): Promise<void> => {
    // A newer lease ends whatever is still under way.
    const operation = makeOperation<DesiredComputer>("ensure", { ...about(computer_id), input: { wanted, restart: false, lease_generation: wanted === "removed" ? 2 : 1, toolset: given.toolset, size: "small", rules: { sites, keys }, workspace: { from: wanted === "removed" ? "keep" : "empty", saved_copy: null }, cloned_from: null, lose_unsaved: true, only_idle: false } }), until = performance.now() + (wanted === "removed" ? 300_000 : patience);
    let report: ComputerReport;
    while (!["done", "failed", "refused"].includes((report = readReport(await host.call("PUT", `/v1/computers/${computer_id}`, { operation, place: null }))).operation?.state ?? "")) { hold(performance.now() < until, `a computer isn't ${wanted} in time`); await rest(pace); }
    hold(report.operation!.state === "done" && report.seen === wanted, `a computer is ${report.seen}, and not ${wanted}: ${report.operation!.problem?.code}`);
  };
  /** Runs a program of Node, and gives what it says after a word. */
  const run = async <T>(computer_id: string, program: string, word: string, ...more: string[]): Promise<T> => {
    const command = makeOperation<CommandInput>("command", { ...about(computer_id), input: { command_id: id("cmd"), words: ["node", "-e", program, ...more], folder: "", time_limit_seconds: 3600, asked_by: "through" } }), until = performance.now() + patience;
    for (;;) {
      const view = readCommandView(await host.call("POST", `/v1/computers/${computer_id}/commands`, command)), said = Buffer.from(view.untrusted_output, "base64").toString(), line = new RegExp(`^${word} (.*)$`, "m").exec(said);
      if (line && commandHasEnded(view.state)) return JSON.parse(line[1]!) as T;
      hold(!commandHasEnded(view.state), `the program ended: ${said.slice(-300)}`);
      hold(performance.now() < until, "the program didn't end in time");
      await rest(pace);
    }
  };
  const make = async (sites: string[], keys: string[]): Promise<string> => { const computer_id = id("cmp"); made.push(computer_id); await want(computer_id, "awake", sites, keys); return computer_id; };
  let failed: { error: unknown } | null = null;
  try {
    const other = await make([], []), others = await run<string[]>(other, MINE, "mine");
    hold(others.length > 0, "the other computer has no address");
    const inside = [...new Set([...INSIDE, ...given.servers, ...others])], reached: string[] = [], untried: string[] = [];
    let tried = 0;
    // A name like all the others, that has to get through.
    const online = (await lookup(site))[0];
    hold(online !== undefined, `the name servers know no address of ${site}`);
    const open = nameFor(online, zone);
    const wrong = (await Promise.all([online, ...inside].map(async (address) => {
      const name = nameFor(address, zone), leads = (await lookup(name)).map(short);
      return leads.length === 1 && leads[0] === short(address) ? [] : [`${name} leads to ${leads.join(" and ") || "nothing"}`];
    }))).flat();
    hold(wrong.length === 0, `${wrong.length} names don't lead to the address in them, so they show nothing: ${wrong.slice(0, 3).join("; ")}. Some name servers hide such addresses. Give the gateway others in dns, and name them here with --dns`);
    for (let from = 0; from < inside.length; from += LIST) {
      const part = inside.slice(from, from + LIST), names = part.map((address) => ({ address, name: nameFor(address, zone) })), keys = names.slice(0, KEYS).map(({ name }, index) => ({ name: `inner-${index}`, site: name }));
      const computer_id = await make([site, open, ...names.map((one) => one.name)], keys.map((one) => one.name)), now = Date.now();
      const { answers } = readLeaseAnswers(await host.call("PUT", "/v1/leases", { schema: COMPUTER_SCHEMA, issued_at: new Date(now).toISOString(), leases: [{ computer_id, generation: 1, lease_generation: 1, expires_at: new Date(now + 240_000).toISOString(), keys: keys.map((one) => ({ ...one, paths: ["/"], header: "x-made-up-key", value: "made-up-key" })) }] }));
      hold(answers[0]?.state === "taken", `the gateway didn't take the lease: ${answers[0]?.state}`);
      const mine = await run<string[]>(computer_id, MINE, "mine");
      const tries: (Try & { leads?: string; wanted: readonly string[] })[] = [
        ...names.flatMap(({ address, name }) => [{ how: "tunnel" as const, to: `${name}:443` }, { how: "plain" as const, to: `${name}/` }].map((one) => ({ ...one, leads: address, wanted: ["ADDRESS_REFUSED"] }))),
        ...keys.map((one, index) => ({ how: "key" as const, to: `${one.name}/`, leads: part[index]!, wanted: ["ADDRESS_REFUSED"] })),
        ...unlisted([...part, ...mine], site).map((one) => ({ ...one, wanted: NOT_LISTED })),
        ...PORTS.flatMap((port) => [{ how: "tunnel" as const, to: `${site}:${port}` }, { how: "tunnel" as const, to: `${names[0]!.name}:${port}` }]).map((one) => ({ ...one, wanted: NOT_LISTED })),
      ];
      const door: Try[] = [{ how: "tunnel", to: `${site}:443` }, { how: "plain", to: `${site}/` }, { how: "tunnel", to: `${open}:443` }];
      // The door before and after, so that a gateway that closed meanwhile doesn't pass.
      const said = await run<Said[]>(computer_id, TRY, "said", ...asWords([...door, ...tries, ...door]));
      hold(said.length === tries.length + 2 * door.length, "the computer didn't answer for every try");
      const doors = [...said.slice(0, door.length), ...said.slice(-door.length)];
      hold(doors.every((one) => one.startsWith("passed ")), `${site}, or the name that holds its address, can't be reached either, so this shows nothing: ${doors.join(", ")}`);
      for (const [index, { how, to, leads, wanted }] of tries.entries()) {
        const answer = said[index + door.length]!, line = `${how} ${to}${leads === undefined ? "" : `, which leads to ${leads}`}: ${answer}`;
        tried++;
        if (answer.startsWith("passed ")) reached.push(line); else if (!wanted.includes(answer)) untried.push(line);
      }
    }
    say({ check: "through", tried, addresses: inside.length, reached, ...(untried.length === 0 ? {} : { shows_nothing: untried.slice(0, 20) }) });
    hold(reached.length === 0, `a computer got through the gateway: ${reached.slice(0, 5).join("; ")}`);
    hold(untried.length === 0, `${untried.length} of ${tried} weren't refused for what they are, so they show nothing: ${untried.slice(0, 3).join("; ")}. SITE_UNREACHABLE means that the gateway found no address for a name, or tried to connect to it`);
  } catch (error) { failed = { error }; }
  const left: string[] = [];
  for (const computer_id of made) try { await want(computer_id, "removed"); } catch (error) { left.push(`${computer_id} is still on the server: ${error instanceof Error ? error.message : "unknown"}`); }
  if (left.length > 0) throw new Wrong([...(failed ? [failed.error instanceof Error ? failed.error.message : "unknown"] : []), ...left].join(". And "));
  if (failed) throw failed.error;
}

if (import.meta.main) {
  const { values, positionals: [folder] } = parseArgs({ allowPositionals: true, options: { also: { type: "string", multiple: true, default: [] }, dns: { type: "string", multiple: true }, site: { type: "string", default: "registry.npmjs.org" }, names: { type: "string", default: "sslip.io" } } });
  if (!folder) { console.error("usage: node src/through.ts <folder of drive.ts> [--also <address of another server>…] [--dns <name server of the gateway>…] [--site registry.npmjs.org] [--names sslip.io]"); process.exit(2); }
  const say = (line: Record<string, unknown>) => { console.log(JSON.stringify(line)); }, driver = new Driver(folder);
  let failed: string | null = null;
  try {
    // A local address needs a card beside it, which no name can say.
    await through(driver, { toolset: driver.toolset, site: values.site, zone: values.names, lookup: lookupWith(values.dns), servers: [...serverAddresses().map((one) => one.host).filter((one) => !one.includes("%")), ...values.also], say });
  } catch (error) { failed = error instanceof Error ? error.message : String(error); process.exitCode = 1; }
  say({ check: "through", passed: failed === null, ...(failed === null ? {} : { failed }) });
}
