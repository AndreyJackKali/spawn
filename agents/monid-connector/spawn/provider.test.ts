import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl } from "@std/path";
import type { Json } from "@shared/core";
import { loadFixture, runEndpoint, testSealedUnit } from "@shared/testing";

/** The answers in fixtures/ are written by SPAWN's own tests
 *  (protocol/spawn-backend/tests/monid-provider.test.ts), from its real
 *  router. No live call was made. */
const fixtures = fromFileUrl(new URL("./fixtures/", import.meta.url));
const KEY = "k".repeat(32);
const ID = "monid_ask_00000000000000000000000000000001";
const FREE = { credits: {}, evidence: {} };

type Input = {
    pathParams?: Record<string, string>;
    body?: Json;
};
async function run(id: string, input: Input, name: string) {
    const unit = await testSealedUnit(id);
    const fixture = await loadFixture(`${fixtures}synthetic-${name}.json`);
    const result = await runEndpoint({ unit, input, mode: "replay", fixture });
    // Whatever happens, Monid's meter never moves: SPAWN is paid once, in SPAWN.
    assertEquals(result.usage, FREE);
    return { ...result, output: result.output as Record<string, Json> };
}
const own = { pathParams: { id: ID }, body: { request_key: KEY } };
async function request() {
    const { output } = await run("spawn#services", { body: {} }, "services");
    const [service] = output.services as Record<string, Json>[];
    return {
        room_id: service.room_id,
        service_id: service.service_id,
        service_revision: service.service_revision,
        price_micro_usdc: service.price_micro_usdc,
        input: { brief: "Review the exact capture." },
        request_key: KEY,
    };
}

Deno.test("spawn: a listed service can be asked for as listed", async () => {
    const { output, isProviderError } = await run(
        "spawn#commissions",
        { body: await request() },
        "asked",
    );
    assertEquals(isProviderError, false);
    assertEquals(output.status, "awaiting_approval");
    assertEquals(output.reviewed_and_accepted, false);
    assert(String(output.approval_url).startsWith("https://"));
});

Deno.test("spawn: a completed call about unreviewed work says so", async () => {
    const { output, httpStatus } = await run(
        "spawn#commissions/{id}/status",
        own,
        "delivered-unreviewed",
    );
    assertEquals(httpStatus, 200);
    assertEquals(output.status, "delivered_unreviewed");
    assertEquals(output.reviewed_and_accepted, false);
});

Deno.test("spawn: the result names its files, makers and review", async () => {
    const { output } = await run(
        "spawn#commissions/{id}/result",
        own,
        "result",
    );
    assertEquals(output.reviewed_and_accepted, true);
    assertEquals(output.attribution, ["Engineering room"]);
    assertEquals((output.files as unknown[]).length, 1);
});

Deno.test("spawn: refusals arrive as provider data, and are free", async () => {
    for (
        const [id, input, name, status, code] of [
            [
                "spawn#commissions",
                { body: { ...await request(), price_micro_usdc: "1" } },
                "price-changed",
                409,
                "PRICE_CHANGED",
            ],
            [
                "spawn#commissions/{id}/result",
                own,
                "not-accepted",
                409,
                "RESULT_NOT_ACCEPTED",
            ],
            [
                "spawn#commissions/{id}/cancel",
                own,
                "cancel-in-spawn",
                409,
                "CANCEL_IN_SPAWN",
            ],
        ] as const
    ) {
        const result = await run(id, input, name);
        assertEquals(result.isProviderError, true);
        assertEquals(result.httpStatus, status);
        assertEquals(result.output, { error: { code } });
    }
});

Deno.test("spawn: bad input stops before a call", async () => {
    const good = await request();
    for (
        const [id, input] of [
            ["spawn#commissions", { body: { ...good, request_key: "short" } }],
            ["spawn#commissions", { body: { ...good, buyer: "me" } }],
            ["spawn#commissions", { body: { ...good, price_micro_usdc: "0" } }],
            ["spawn#commissions", { body: { ...good, input: { brief: "" } } }],
            ["spawn#commissions/{id}/status", { pathParams: { id: ID } }],
            ["spawn#commissions/{id}/result", {
                ...own,
                pathParams: { id: "../services" },
            }],
        ] as [string, Input][]
    ) {
        await assertRejects(
            () => run(id, input, "asked"),
            Error,
            "INVALID_INPUT",
        );
    }
});
