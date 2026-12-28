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
  if (!address?.includes(":")) return address || "unknown";
  const [head, tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array(gap).fill("0"), ...right].slice(0, 4).join(":");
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
// These two can create a record. Count them more heavily.
const creates = new Set(["prepare", "abort"]);
const backchannel = /^\/xwib\/v1\/(?:prepare|abort|status|redeem)$/;

export default {
  async fetch(request, env) {
    try {
      if (!env.VISITOR_LIMIT?.limit || !env.PARTNER_LIMIT?.limit)
        throw Error("Rate limits are required");
      const from = network(request.headers.get("x-xwib-client"));
      const path = new URL(request.url).pathname;
      const limiter = backchannel.test(path) ? env.PARTNER_LIMIT : env.VISITOR_LIMIT;
      if (!(await allowed(limiter, "from:" + from))) return refuse(path, "slow_down", 429);
      const broker = createBroker(env, async (cmd) => {
        // One partner cannot use up another partner's allowance.
        if (
          !cmd.browser &&
          cmd.action !== "arrive" &&
          !(await allowed(env.PARTNER_LIMIT, "world:" + cmd.world, creates.has(cmd.action) ? 5 : 1))
        )
          return { status: 429, body: { error: "slow_down" } };
        const id = env.VISITS.idFromName(cmd.world + "/" + cmd.visit);
        const reply = await env.VISITS.get(id).fetch("https://visit.internal/", {
          method: "POST",
          body: JSON.stringify(cmd),
        });
        if (!reply.ok) throw Error("visit unavailable");
        return reply.json();
      });
      return await broker(request);
    } catch {
      return refuse(new URL(request.url).pathname, "portal_unavailable", 503);
    }
  },
};
