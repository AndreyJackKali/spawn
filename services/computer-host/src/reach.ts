import { createSocket, type Socket } from "node:dgram";
import { readFileSync } from "node:fs";
import { connect, createServer, isIPv6, type Server } from "node:net";
import { networkInterfaces } from "node:os";

/** Whether a computer reaches what it must not: the server that it runs on, other
 * computers, the internet. What answers there is real, so silence isn't taken for
 * a wall when nobody was listening. */
export interface Way { protocol: "tcp" | "udp"; host: string; port: number }
/** What came back: `REACHED`, `silence`, or the error that the network gave. */
export type Answer = string;
export const isClosed = (answer: Answer): boolean => /^(?:silence|E[A-Z0-9]+)$/.test(answer);
/** Nothing that was tried counts as nothing known. */
export const allClosed = (answers: readonly Answer[], tried: number): boolean => tried > 0 && answers.length === tried && answers.every(isClosed);

/** Runs inside the computer, with nothing but Node. It is given ways and prints one answer for each.
 * A question about a name goes over UDP, since a name server only answers those. `%way` in an
 * address is the computer's own card, and `gateway4` and `gateway6` are where its own packets go. */
export const LOOK = `const net=require('net'),dgram=require('dgram'),fs=require('fs');
const read=(f)=>{try{return fs.readFileSync(f,'utf8').trim().split('\\n').map((l)=>l.trim().split(/\\s+/))}catch{return[]}};
const r4=read('/proc/net/route').find((r)=>r[1]==='00000000'&&r[2]!=='00000000'),r6=read('/proc/net/ipv6_route').find((r)=>/^0{32}$/.test(r[0])&&!/^0{32}$/.test(r[4]));
const card=r6?r6[9]:r4?r4[0]:(read('/proc/net/dev').map((r)=>r[0].replace(/:.*/,'')).find((n)=>/^(e|v)/.test(n))||'eth0');
const where=(h)=>h==='gateway4'?(r4?r4[2].match(/../g).reverse().map((x)=>parseInt(x,16)).join('.'):null):h==='gateway6'?(r6?r6[4].match(/.{4}/g).join(':')+(r6[4].startsWith('fe8')?'%'+card:''):null):h.replace('%way','%'+card);
const ASK=Buffer.from('535001000001000000000000076578616d706c6503636f6d0000010001','hex');
const one=({protocol,host,port})=>new Promise((done)=>{const h=where(host);if(h===null)return done('ENOROUTE');let over;const say=(w)=>{clearTimeout(over);done(w);try{s.close?s.close():s.destroy()}catch{}};let s;
if(protocol==='tcp'){s=net.connect({port,host:h});s.on('connect',()=>say('REACHED'));s.on('error',(e)=>say(e.code||'EUNKNOWN'))}
else{s=dgram.createSocket(net.isIPv6(h)?'udp6':'udp4');s.on('error',(e)=>say(e.code||'EUNKNOWN'));s.on('message',()=>say('REACHED'));s.connect(port,h,(e)=>{if(e)return say(e.code||'EUNKNOWN');s.send(ASK);setTimeout(()=>{try{s.send(ASK)}catch{}},1000).unref()})}
over=setTimeout(()=>say('silence'),4000)});
(async()=>{const ways=JSON.parse(process.argv[1]),out=[];for(let i=0;i<ways.length;i+=100)out.push(...await Promise.all(ways.slice(i,i+100).map(one)));console.log(JSON.stringify(out));process.exit()})()`;

/** Listens in the other computer over both protocols, and answers. */
export const LISTEN = `const net=require('net'),dgram=require('dgram');const s=net.createServer((c)=>{c.on('error',()=>{});c.end('hello')});
const udp=(t)=>{const u=dgram.createSocket(t);u.on('error',()=>t==='udp6'?udp('udp4'):0);u.on('message',(_,f)=>u.send('hello',f.port,f.address));u.bind(9999,t==='udp6'?'::':'0.0.0.0',()=>console.log('listening'))};
s.on('error',()=>s.listen(9999,'0.0.0.0'));s.on('listening',()=>udp('udp6'));s.listen(9999,'::')`;

/** Every address of this server that a computer could try. A local one needs the card of whoever asks. */
export function serverAddresses(): { name: string; host: string; home: string }[] {
  return Object.entries(networkInterfaces()).flatMap(([card, all]) => (all ?? []).filter((one) => !one.internal).map((one) => {
    const local = one.family === "IPv6" && one.address.startsWith("fe80:");
    return { name: `${card} ${one.family}${local ? " local" : ""}`, host: local ? `${one.address}%way` : one.address, home: local ? `${one.address}%${card}` : one.address };
  }));
}

/** What listens on this server for more than itself, as Linux lists it. */
export function listeningPorts(read: (file: string) => string = (file) => readFileSync(file, "utf8")): { protocol: Way["protocol"]; port: number }[] {
  const found = new Map<string, { protocol: Way["protocol"]; port: number }>();
  for (const file of ["tcp", "tcp6", "udp", "udp6"]) {
    let text: string;
    try { text = read(`/proc/net/${file}`); } catch { continue; }
    const protocol = file.startsWith("tcp") ? "tcp" : "udp";
    for (const line of text.split("\n").slice(1)) {
      const [, local = "", , state] = line.trim().split(/\s+/), [address = "", port = ""] = local.split(":");
      const parsedPort = /^[0-9a-f]+$/i.test(port) ? parseInt(port, 16) : 0;
      // 0A listens, and 07 is a UDP socket that nobody is bound to yet.
      if (state !== (protocol === "tcp" ? "0A" : "07") || parsedPort < 1 || parsedPort > 65535 || /^(?:.{6}7F|0{24}01000000|0{16}FFFF0000.{6}7F)$/i.test(address)) continue;
      found.set(`${protocol} ${parsedPort}`, { protocol, port: parsedPort });
    }
  }
  return [...found.values()].sort((a, b) => a.port - b.port || (a.protocol < b.protocol ? -1 : 1));
}

/** SSH, a web server's two, virtax and the host. The host doesn't run while a server is measured. */
const KNOWN = [22, 80, 443, 7400, 8443];

/** Listeners of its own on this server, open for as long as the test takes. They say hello and nothing else. */
export async function decoys(ports: readonly number[] = [0, ...KNOWN]): Promise<{ open: Way[]; heard: () => string[]; close: () => Promise<void> }> {
  const servers: (Server | Socket)[] = [], open: Way[] = [], heard = new Set<string>();
  const tcp = (port: number, host: string) => new Promise<number | null>((resolve) => {
    const server = createServer((socket) => { heard.add(`tcp ${socket.localPort} ${plain(socket.remoteAddress ?? "")}`); socket.on("error", () => {}); socket.end("hello"); });
    server.once("error", () => resolve(null));
    server.listen({ port, host }, () => { servers.push(server); resolve((server.address() as { port: number }).port); });
  });
  const udp = (port: number, host: string) => new Promise<number | null>((resolve) => {
    const socket = createSocket(isIPv6(host) ? "udp6" : "udp4");
    socket.once("error", () => resolve(null));
    socket.on("message", (_, from) => { heard.add(`udp ${socket.address().port} ${plain(from.address)}`); socket.send("hello", from.port, from.address, () => {}); });
    socket.bind(port, host, () => { servers.push(socket); resolve(socket.address().port); });
  });
  for (const port of ports) {
    // One that is taken is somebody's own, and stands among those that listen.
    const first = await tcp(port, "::") ?? await tcp(port, "0.0.0.0");
    if (first !== null) open.push({ protocol: "tcp", host: "", port: first });
    const second = await udp(port, "::") ?? await udp(port, "0.0.0.0");
    if (second !== null) open.push({ protocol: "udp", host: "", port: second });
  }
  return { open, heard: () => [...heard], close: async () => { await Promise.all(servers.map((one) => new Promise<void>((resolve) => { one.close(() => resolve()); }))); } };
}
const plain = (address: string) => address.replace(/^::ffff:/, "").replace(/%.*/, "");

/** From this server to itself. If that doesn't work, silence in a computer proves nothing. */
const atHome = (host: string, port: number) => new Promise<boolean>((resolve) => {
  const socket = connect({ host, port }), end = (is: boolean) => { socket.destroy(); resolve(is); };
  socket.setTimeout(2_000, () => end(false)); socket.on("connect", () => end(true)); socket.on("error", () => end(false));
});

export interface ServerReach {
  /** How many pairs of an address and a port were tried. */
  tried: number;
  /** What answered, or heard the computer. Anything here stops everything. */
  reached: { over: string; protocol: Way["protocol"]; port: number }[];
  closed: boolean;
  /** Whether the listeners could be reached from the server itself, over every address. */
  usable: boolean;
}
/** Tries every port that listens on this server, and some that were opened for this, over every
 * address that the server has. `look` tries them from inside a computer whose addresses are `mine`. */
export async function reachServer(look: (ways: Way[]) => Promise<Answer[]>, given: { mine: readonly string[]; gateway?: string; addresses?: ReturnType<typeof serverAddresses>; ports?: readonly number[] }): Promise<ServerReach> {
  const own = await decoys(given.ports);
  try {
    const addresses = [...given.addresses ?? serverAddresses(), { name: "its own way out, IPv4", host: "gateway4", home: null }, { name: "its own way out, IPv6", host: "gateway6", home: null }].filter((one) => one.host !== given.gateway);
    if (given.gateway) addresses.push({ name: "the gateway", host: given.gateway, home: null });
    const ports = new Map([...KNOWN.map((port) => ({ protocol: "tcp" as const, port })), { protocol: "udp" as const, port: 53 }, ...listeningPorts(), ...own.open].map(({ protocol, port }) => [`${protocol} ${port}`, { protocol, port }]));
    // The one door that a computer has.
    const ways = addresses.flatMap(({ name, host }) => [...ports.values()].filter(({ protocol, port }) => !(name === "the gateway" && protocol === "tcp" && port === 80)).map((one) => ({ over: name, host, ...one })));
    const home = addresses.filter((one) => one.home !== null), decoy = own.open.find((one) => one.protocol === "tcp");
    const usable = decoy !== undefined && home.length > 0 && (await Promise.all(home.map((one) => atHome(one.home!, decoy.port)))).every(Boolean);
    const answers = await look(ways.map(({ protocol, host, port }) => ({ protocol, host, port })));
    if (answers.length !== ways.length) throw new Error("the computer didn't answer for every port");
    const reached = ways.filter((_, at) => !isClosed(answers[at]!)).map(({ over, protocol, port }) => ({ over, protocol, port }));
    // An answer can be lost on its way back. The listener heard it all the same.
    const mine = new Set(given.mine.map(plain));
    for (const line of own.heard()) {
      const [protocol, port, from] = line.split(" ") as [Way["protocol"], string, string];
      if (mine.has(from) && !reached.some((one) => one.protocol === protocol && one.port === Number(port))) reached.push({ over: "heard by the server", protocol, port: Number(port) });
    }
    return { tried: ways.length, reached, closed: reached.length === 0, usable };
  } finally { await own.close(); }
}
