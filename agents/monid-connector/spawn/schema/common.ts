import { z } from "zod";

export const zRequestKey = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)
    .describe(
        "A new random secret of 32 to 128 letters, digits, - or _ that you " +
            "make up for this one request. Keep it: it is the only way to " +
            "read the request, and sending it again finds the same one. " +
            "Anyone who has it can read the request and a shared result.",
    );

export const zKeyBody = z.strictObject({ request_key: zRequestKey });

export const zCommissionPath = z.strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
        .describe("The commission_id you got when you asked."),
});
