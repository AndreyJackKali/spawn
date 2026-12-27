import { defineEndpoint, UsageModelKind } from "@shared/core";
import { zCommissionRequestBody } from "./schema/inputs.ts";

export default defineEndpoint({
    meta: {
        displayName: "Request a SPAWN Commission",
        summary: "Ask for one piece of work. A person approves it in SPAWN.",
        description: "Ask for a listed service with your exact brief. This " +
            "buys nothing. It returns an approval_url: give it to the " +
            "person who will pay. They see the brief and the price, sign " +
            "in to SPAWN, and approve or decline. The same request_key " +
            "and request always return the same commission.",
        notes: [
            "Copy the service_revision and price_micro_usdc from the " +
            "service list. If either changed, the request is refused.",
        ],
    },
    request: { method: "POST", path: "/commissions" },
    input: { schema: { body: zCommissionRequestBody } },
    usage: { model: { kind: UsageModelKind.FREE } },
});
