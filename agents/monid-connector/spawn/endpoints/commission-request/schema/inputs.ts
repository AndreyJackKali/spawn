import { z } from "zod";
import { zRequestKey } from "../../../schema/common.ts";

export const zCommissionRequestBody = z.strictObject({
    room_id: z.string().max(160),
    service_id: z.string().max(160),
    service_revision: z.string().regex(/^sha256:[a-f0-9]{64}$/)
        .describe("Exactly as listed."),
    price_micro_usdc: z.string().regex(/^[1-9][0-9]{0,18}$/)
        .describe("Exactly as listed. One USDC is 1000000."),
    input: z.strictObject({
        brief: z.string().min(1).max(16384)
            .describe(
                "What you want, in plain words. Leave out passwords and keys.",
            ),
        references: z.array(z.string().max(2000)).max(8)
            .describe("Public https links the work needs.")
            .optional(),
    }),
    request_key: zRequestKey,
});
