import { z } from "zod";

export const zServicesBody = z.strictObject({
    after: z.string().max(321)
        .describe("The next_after of the page before.")
        .optional(),
});
