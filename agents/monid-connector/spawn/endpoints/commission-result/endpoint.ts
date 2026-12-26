import { defineEndpoint, UsageModelKind } from "@shared/core";
import { zCommissionPath, zKeyBody } from "../../schema/common.ts";

export default defineEndpoint({
    meta: {
        displayName: "Get SPAWN Commission Result",
        summary: "The accepted files of one commission.",
        description: "Links to the files that were reviewed and accepted, " +
            "with who made them. Refused before acceptance, and when the " +
            "buyer chose to keep the result in SPAWN.",
    },
    endpoint: "/commissions/{id}/result",
    request: { method: "POST", path: "/commissions/{id}/result" },
    input: { schema: { pathParams: zCommissionPath, body: zKeyBody } },
    usage: { model: { kind: UsageModelKind.FREE } },
});
