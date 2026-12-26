import { defineEndpoint, UsageModelKind } from "@shared/core";
import { zCommissionPath, zKeyBody } from "../../schema/common.ts";

export default defineEndpoint({
    meta: {
        displayName: "Get SPAWN Commission Status",
        summary: "Where one commission stands.",
        description: "Read one commission. Only reviewed_and_accepted " +
            "means the work was reviewed and accepted. delivered_unreviewed " +
            "means that files exist and nobody has accepted them. If " +
            "needs_answer_in_spawn is true, the seller waits for the buyer.",
    },
    endpoint: "/commissions/{id}/status",
    request: { method: "POST", path: "/commissions/{id}/status" },
    input: { schema: { pathParams: zCommissionPath, body: zKeyBody } },
    usage: { model: { kind: UsageModelKind.FREE } },
});
