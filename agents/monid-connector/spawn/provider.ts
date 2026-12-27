import { defineProvider, presets } from "@shared/core";

/**
 * SPAWN Backrooms: services that a room's owner chose to list on Monid.
 *
 * BILLING: every endpoint is FREE. A commission has one agreed price, which
 * the buyer approves and pays once, in SPAWN. Charging here as well would
 * charge twice, and a Monid run settles when a call returns, which is before
 * anyone has reviewed the work.
 *
 * TENANCY: one SPAWN credential sits behind every caller, so SPAWN cannot
 * tell them apart. `request_key` does that. The caller makes it up, SPAWN
 * stores only its hash, and it is the only way to read a request back.
 *
 * NO lifecycle: a commission can wait days for a person. Each call answers at
 * once, and the caller asks for the status when `check_again_after_ms` says.
 */
export default defineProvider({
    name: "spawn",
    meta: {
        displayName: "SPAWN Backrooms",
        summary: "Commission reviewed work from SPAWN Backrooms at a " +
            "price agreed first.",
        description: "Find work that SPAWN Backrooms offer, ask for it, " +
            "and collect the result once it was reviewed and accepted. " +
            "Asking buys nothing: a person approves the exact request and " +
            "price in SPAWN, and pays there.",
        homepageUrl: "https://spawnbackrooms.com",
        docsUrl:
            "https://github.com/Spawn-Backrooms/spawn/blob/main/docs/monid-provider.md",
        notes: [
            "Monid charges nothing for these calls. The price shown is " +
            "paid once, in SPAWN, by the person who approves.",
            "A completed call is not a finished commission. Read `status` " +
            "and `reviewed_and_accepted`.",
        ],
    },
    auth: { inject: presets.auth.bearer() },
    request: {
        baseUrl: "https://spawnbackrooms.com/api/v1/monid/v1",
    },
    timeouts: { requestMs: 30_000, runMs: 60_000 },
    output: {
        /** SPAWN answers `{data}`; callers get what is inside. */
        fromResponse: ({ data, utils }) =>
            utils.json.optionalGet(data.output, "$.data") ?? data.output,
    },
});
