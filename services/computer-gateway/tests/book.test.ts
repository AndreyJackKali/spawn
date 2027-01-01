import assert from "node:assert/strict";
import test from "node:test";
import { Book } from "../src/book.ts";
import { COMPUTER_SCHEMA } from "../src/contract.ts";

test("Book rejects non-finite lease timestamps and excludes mismatched lease generations from state()", () => {
  let steady = 1_000;
  const wall = 1_700_000_000_000;
  const book = new Book({ wall: () => wall, steady: () => steady });
  try {
    const id = "cmp_" + "a".repeat(20);
    const caller = { machine: "m1", computer_id: id, generation: 1 };
    book.open({ ...caller, lease_generation: 1, rules: { sites: ["github.com"], keys: [] } });
    assert.deepEqual(
      book.lease({
        schema: COMPUTER_SCHEMA,
        issued_at: new Date(wall).toISOString(),
        leases: [{ computer_id: id, generation: 1, lease_generation: 1, expires_at: new Date(wall + 240_000).toISOString(), keys: [] }],
      }),
      [{ computer_id: id, state: "taken" }],
    );
    assert.deepEqual(book.state(), { open: 1, leased: 1, running_out: 0, connections: 0, refused: [] });

    // Rotating to lease_generation 2 shuts access until a matching lease arrives; state() must reflect that.
    book.open({ ...caller, lease_generation: 2, rules: { sites: ["github.com"], keys: [] } });
    assert.equal(book.rules(caller), null);
    assert.deepEqual(book.state(), { open: 1, leased: 0, running_out: 1, connections: 0, refused: [] });

    // Unparseable timestamps must be refused as stale and must never grant perpetual access via NaN.
    assert.deepEqual(
      book.lease({
        schema: COMPUTER_SCHEMA,
        issued_at: "not-a-date",
        leases: [{ computer_id: id, generation: 1, lease_generation: 2, expires_at: new Date(wall + 240_000).toISOString(), keys: [] }],
      }),
      [{ computer_id: id, state: "stale" }],
    );
    assert.deepEqual(
      book.lease({
        schema: COMPUTER_SCHEMA,
        issued_at: new Date(wall + 1_000).toISOString(),
        leases: [{ computer_id: id, generation: 1, lease_generation: 2, expires_at: "not-a-date", keys: [] }],
      }),
      [{ computer_id: id, state: "stale" }],
    );
    steady += 999_999_999;
    assert.equal(book.rules(caller), null);
  } finally {
    book.end();
  }
});
