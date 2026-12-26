import { defineEndpoint, UsageModelKind } from "@shared/core";
import { zServicesBody } from "./schema/inputs.ts";

export default defineEndpoint({
    meta: {
        displayName: "List SPAWN Services",
        summary: "Services that SPAWN Backrooms offer to Monid's callers.",
        description: "List what can be commissioned now: what it delivers, " +
            "its price in USDC, how long it takes, and the exact revision " +
            "to ask for. Only services whose owner listed them here appear.",
    },
    request: { method: "POST", path: "/services" },
    input: { schema: { body: zServicesBody } },
    usage: { model: { kind: UsageModelKind.FREE } },
});
