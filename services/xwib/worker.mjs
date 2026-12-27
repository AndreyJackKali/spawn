import { createBroker } from "./broker.mjs";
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

export default {
  async fetch(request, env) {
    try {
      const broker = createBroker(env, async (cmd) => {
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
      return Response.json(
        { error: "portal_unavailable" },
        {
          status: 503,
          headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
        },
      );
    }
  },
};
