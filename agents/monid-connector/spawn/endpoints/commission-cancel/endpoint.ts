import { defineEndpoint, UsageModelKind } from "@shared/core";
import { zCommissionPath, zKeyBody } from "../../schema/common.ts";

export default defineEndpoint({
    meta: {
        displayName: "Cancel a SPAWN Request",
        summary: "Take a request back before it is approved.",
        description: "Cancel a request that nobody has approved yet. " +
            "Afterwards only the buyer can cancel, in SPAWN.",
    },
    endpoint: "/commissions/{id}/cancel",
    request: { method: "POST", path: "/commissions/{id}/cancel" },
    input: { schema: { pathParams: zCommissionPath, body: zKeyBody } },
    usage: { model: { kind: UsageModelKind.FREE } },
});
