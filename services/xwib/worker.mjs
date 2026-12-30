import { createBroker, refuse } from "./broker.mjs";
import { transition } from "./visit.mjs";

// Only the service worker can address this class. The browser cannot pass
// internal commands, clock values, proof hashes or admission flags to it.
export class GuestVisit {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const command = await request.json();
    const result = await this.ctx.storage.transaction(async (tx) => {
      const previous = await tx.get("visit");
      const { record, status, body } = transition(previous, command, Date.now());
      if (record && JSON.stringify(previous) !== JSON.stringify(record)) {
        await tx.put("visit", record);
        if (!previous) await tx.setAlarm(record.purgeAt);
      }
      return { status, body };
    });
    return Response.json(result);
  }

  async alarm() {
    // Never extend a grant on a retry. Only terminal replay protection outlives
    // the lease. Expiry is checked on each request even when alarms run late.
    const record = await this.ctx.storage.get("visit");
    if (!record) return;
    if (record.purgeAt > Date.now()) return this.ctx.storage.setAlarm(record.purgeAt);
    await this.ctx.storage.deleteAll();
  }
}

// A home connection usually owns a whole IPv6 /64, so count it as one visitor.
export function network(address) {
  if (typeof address !== "string") return "unknown";
  let cleaned = address.trim().toLowerCase();
  if (!cleaned) return "unknown";
  if (cleaned.startsWith("[")) {
    const close = cleaned.indexOf("]");
    if (close < 0) return "unknown";
    cleaned = cleaned.slice(1, close);
  }
  const zone = cleaned.indexOf("%");
  if (zone >= 0) cleaned = cleaned.slice(0, zone);
  if (!cleaned) return "unknown";
  if (!cleaned.includes(":")) return cleaned;

  // Expand a trailing dotted IPv4 quad (e.g. ::ffff:198.51.100.7) into two 16-bit hextets
  // so IPv4-mapped clients do not all collapse into the 0:0:0:0 rate-limit bucket.
  const lastColon = cleaned.lastIndexOf(":");
  if (cleaned.includes(".", lastColon + 1)) {
    const octets = cleaned.slice(lastColon + 1).split(".");
    if (
      octets.length !== 4 ||
      !octets.every((o) => /^(?:0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)
    ) {
      return "unknown";
    }
    const nums = octets.map(Number);
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    cleaned = cleaned.slice(0, lastColon + 1) + hi + ":" + lo;
  }

  const parts = cleaned.split("::");
  if (parts.length > 2) return "unknown";
  const [head, tail] = parts;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  let full;
  if (parts.length === 1) {
    if (left.length !== 8) return "unknown";
    full = left;
  } else {
    if (left.length + right.length >= 8) return "unknown";
    full = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  }
  if (!full.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return "unknown";
  const vals = full.map((g) => parseInt(g, 16));
  if (
    vals[0] === 0 &&
    vals[1] === 0 &&
    vals[2] === 0 &&
    vals[3] === 0 &&
    vals[4] === 0 &&
    vals[5] === 0xffff
  ) {
    return `${vals[6] >> 8}.${vals[6] & 0xff}.${vals[7] >> 8}.${vals[7] & 0xff}`;
  }
  return vals.slice(0, 4).map((v) => v.toString(16)).join(":");
}

// Limits are approximate and per Cloudflare location. A limiter outage must
// not strand a returning guest, so only a clear refusal stops a request.
async function allowed(limiter, key, delta = 1) {
  try {
    return (await limiter.limit({ key, delta })).success !== false;
  } catch {
    return true;
  }
}
// Creating a record counts per world: starting a visit, or cancelling one that
// never reached this service. Everything else counts per visit, so whoever
// starts and cancels nonstop does not hold up the other guests of that world.
const creating = ({ action, world }) => [action + ":" + world, 5];
const using = ({ world, visit }) => ["visit:" + world + "/" + visit, 1];
const slow = { status: 429, body: { error: "slow_down" } };
// A project's server is never counted by address. All Cloudflare Workers share
// one, so strangers could use up its limit. The broker checks the key first,
// and a request without the right key reaches neither a limit nor a visit.
const backchannel = /^\/xwib\/v1\/(?:prepare|abort|status|redeem)$/;

export default {
  async fetch(request, env) {
    try {
      if (!env.VISITOR_LIMIT?.limit || !env.PARTNER_LIMIT?.limit)
        throw Error("Rate limits are required");
      const from = network(request.headers.get("x-xwib-client"));
      const path = new URL(request.url).pathname;
      if (!backchannel.test(path) && !(await allowed(env.VISITOR_LIMIT, "from:" + from)))
        return refuse(path, "slow_down", 429);
      const broker = createBroker(env, async (cmd) => {
        const send = async (command) => {
          const id = env.VISITS.idFromName(cmd.world + "/" + cmd.visit);
          const reply = await env.VISITS.get(id).fetch("https://visit.internal/", {
            method: "POST",
            body: JSON.stringify(command),
          });
          if (!reply.ok) throw Error("visit unavailable");
          return reply.json();
        };
        // Browser requests were counted by address.
        if (cmd.browser || cmd.action === "arrive") return send(cmd);
        if (cmd.action !== "prepare") {
          if (!(await allowed(env.PARTNER_LIMIT, ...using(cmd)))) return slow;
          if (cmd.action !== "abort") return send(cmd);
          const result = await send({ ...cmd, known: true });
          if (result.body.error !== "unknown_visit") return result;
        }
        return (await allowed(env.PARTNER_LIMIT, ...creating(cmd))) ? send(cmd) : slow;
      });
      return await broker(request);
    } catch {
      return refuse(new URL(request.url).pathname, "portal_unavailable", 503);
    }
  },
};
