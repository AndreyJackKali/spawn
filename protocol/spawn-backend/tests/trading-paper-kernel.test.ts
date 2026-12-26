import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  indexAllocationDefinition,
  paperReplayCommand,
  paperStrategyDefinition,
  type PaperPortfolio,
  type PaperQuoteObservation,
  type PaperReplayCommand,
} from "../src/trading/contracts";
import {
  INDEX_FIXTURE_INSTRUMENT,
  indexFixtureInput,
} from "../src/trading/fixtures";
import {
  cashFlow,
  copy,
  createPortfolio,
  prepareDecision,
  settleDecision,
} from "../src/trading/paper";
import {
  ceilRatio,
  decide,
  markedValue,
  openRiskDay,
  portfolioView,
  riskDay,
} from "../src/trading/policy";

const OPEN = Date.parse("2026-10-30T13:30:00.000Z");
const MONDAY = Date.parse("2026-11-02T14:30:00.000Z");
const HALF_HOUR = 1_800_000;
function initial(): PaperPortfolio {
  const definition = indexAllocationDefinition(INDEX_FIXTURE_INSTRUMENT);
  return createPortfolio({
    strategy_id: "strategy_1",
    version: 1,
    definition_hash: hash(definition),
    definition,
  }).state;
}
function inputFor(
  state: PaperPortfolio,
  at = OPEN,
  price = "500000000",
  open = OPEN,
): PaperReplayCommand {
  const input = indexFixtureInput(state, "buy");
  input.decision_at_ms = at;
  input.snapshot.snapshot_id = "snapshot_" + at;
  input.snapshot.observed_at_ms = at;
  input.snapshot.issuer_evidence_expires_at_ms = at + 60_000;
  input.snapshot.session.opens_at_ms = open;
  input.snapshot.session.closes_at_ms = open + 23_400_000;
  input.snapshot.mark!.observed_at_ms = at;
  input.snapshot.mark!.valid_until_ms = at + 60_000;
  input.snapshot.mark!.price_usdc_micros_per_scaled_unit.numerator = price;
  input.quote_observations = [];
  return sizedQuotes(state, input);
}
function sizedQuotes(
  state: PaperPortfolio,
  input: PaperReplayCommand,
): PaperReplayCommand {
  const preview = copy(state);
  openRiskDay(preview, input.decision_at_ms);
  const decision = decide(preview, input);
  input.quote_observations = [];
  if (
    input.snapshot.mark &&
    (decision.action === "buy" || decision.action === "sell")
  ) {
    const q: PaperQuoteObservation = {
      quote_id: "quote_" + input.decision_at_ms,
      snapshot_id: input.snapshot.snapshot_id,
      source_id: "fixture:spyx-v1",
      evidence_mode: "fixture",
      side: decision.action,
      stock_raw_units: decision.stock_raw_units,
      gross_usdc_micros: ceilRatio(
        markedValue(decision.stock_raw_units, input.snapshot.mark),
      ).toString(),
      trading_fee_usdc_micros: "0",
      execution_fee_usdc_micros: "0",
      observed_at_ms: input.decision_at_ms,
      available_at_ms: input.decision_at_ms,
      valid_until_ms: input.decision_at_ms + 10_000,
      amount_context: copy(input.snapshot.mark.amount_context),
      adverse_impact_bps: 0,
      round_trip_loss_bps: 0,
    };
    input.quote_observations = [
      q,
      {
        ...q,
        quote_id: q.quote_id + "_after",
        observed_at_ms: input.decision_at_ms + 500,
        available_at_ms: input.decision_at_ms + 500,
      },
    ];
  }
  return input;
}
function run(
  state: PaperPortfolio,
  input: PaperReplayCommand,
  id = "attempt_" + input.decision_at_ms,
) {
  const prepared = prepareDecision(state, id, input);
  return settleDecision(prepared.state, prepared.attempt);
}

describe("Index Allocation v1 and exact paper accounting", () => {
  it("treats issuer expiry as exclusive before admitting a decision or replacing its mark", () => {
    const state = initial(),
      input = inputFor(state);
    input.snapshot.issuer_evidence_expires_at_ms = OPEN;
    const result = run(state, input);
    expect(result.receipt.status).toBe("refused");
    expect(result.receipt.reason).toBe("ISSUER_EVIDENCE_UNAVAILABLE");
    expect(result.state.last_mark).toBeNull();
  });
  it.each([250, 500])(
    "refuses a fill after issuer evidence expires at decision + %i ms",
    (expiry) => {
      const state = initial(),
        input = inputFor(state);
      input.snapshot.issuer_evidence_expires_at_ms = OPEN + expiry;
      const result = run(state, input);
      expect(result.receipt.status).toBe("no_fill");
      expect(result.receipt.reason).toBe("ISSUER_EVIDENCE_UNAVAILABLE");
      expect(result.state.stock_raw_units).toBe("0");
      expect(result.state.cash_usdc_micros).toBe("10000000000");
      expect(result.state.reservations).toEqual({});
    },
  );
  it("refuses a fill at the session close even when the original decision and quote were eligible", () => {
    const state = initial(),
      input = inputFor(state);
    input.snapshot.session.closes_at_ms = OPEN + 500;
    const result = run(state, input);
    expect(result.receipt.status).toBe("no_fill");
    expect(result.receipt.reason).toBe("REGULAR_SESSION_REQUIRED");
    expect(result.state.cash_usdc_micros).toBe("10000000000");
  });
  it("keeps an expired benchmark unavailable when the actual no-fill portfolio contains only cash", () => {
    const state = initial(),
      input = inputFor(state);
    input.quote_observations = input.quote_observations.slice(0, 1);
    const result = run(state, input);
    expect(result.receipt.status).toBe("no_fill");
    expect(result.state.stock_raw_units).toBe("0");
    expect(result.state.benchmark.stock_raw_units).not.toBe("0");
    const view = portfolioView(result.state, OPEN + 60001);
    expect(view.equity_usdc_micros).toBe("10000000000");
    expect(view.benchmark_equity_usdc_micros).toBeNull();
    expect(view.benchmark_unavailable_reason).toBe(
      "MARK_UNAVAILABLE_OR_EXPIRED",
    );
  });
  it("generates buy, allocate, exact-band hold, sell and unavailable outcomes from snapshots", () => {
    let state = initial();
    const receipts = [];
    for (const scenario of [
      "buy",
      "allocate",
      "hold",
      "sell",
      "unavailable",
    ] as const) {
      const result = run(state, indexFixtureInput(state, scenario));
      state = result.state;
      receipts.push(result.receipt);
    }
    expect(receipts.map((r) => [r.decision.action, r.status])).toEqual([
      ["buy", "filled"],
      ["buy", "filled"],
      ["hold", "held"],
      ["sell", "filled"],
      ["refuse", "refused"],
    ]);
    expect(receipts[0].fill_observation!.stock_raw_units).toBe("500000000");
    expect(state.cash_usdc_micros).toBe("6500000000");
    expect(state.stock_raw_units).toBe("812500000");
    expect(state.cost_basis_usdc_micros).toBe("4062500000");
    expect(state.realized_pnl_usdc_micros).toBe("562500000");
    expect(portfolioView(state).equity_usdc_micros).toBeNull();
    expect(
      receipts.every(
        (r) =>
          r.mode === "paper" && r.simulated && r.evidence_mode === "fixture",
      ),
    ).toBe(true);
  });
  it.each([4500, 5500])(
    "holds at the exact %i basis-point boundary",
    (weight) => {
      const state = initial();
      state.last_mark = inputFor(state).snapshot.mark;
      state.cash_usdc_micros = String((10000 - weight) * 1_000_000);
      state.stock_raw_units = String(weight * 200_000);
      const input = inputFor(state);
      openRiskDay(state, OPEN);
      expect(decide(state, input).reason).toBe("WITHIN_ALLOCATION_BAND");
    },
  );
  it("rounds in raw units without floating point above JavaScript's safe integer range", () => {
    const state = initial();
    const input = inputFor(state, OPEN, "1");
    input.snapshot.mark!.amount_context = {
      decimals: 9,
      multiplier: { numerator: "3", denominator: "2" },
    };
    sizedQuotes(state, input);
    const result = run(state, input);
    expect(BigInt(result.state.stock_raw_units)).toBeGreaterThan(
      BigInt(Number.MAX_SAFE_INTEGER),
    );
    expect(result.state.stock_raw_units).toBe("1666666666666666666");
    expect(result.receipt.fill_observation!.gross_usdc_micros).toBe(
      "2500000000",
    );
  });
  it("bounds stock sizing by the remaining u64 holding capacity", () => {
    const state = initial();
    const firstInput = inputFor(state, OPEN, "100000000");
    firstInput.snapshot.mark!.amount_context = {
      decimals: 18,
      multiplier: { numerator: "3", denominator: "2" },
    };
    sizedQuotes(state, firstInput);
    const first = run(state, firstInput);
    const nextInput = inputFor(first.state, OPEN + HALF_HOUR, "100000000");
    nextInput.snapshot.mark!.amount_context = copy(
      firstInput.snapshot.mark!.amount_context,
    );
    sizedQuotes(first.state, nextInput);
    const next = run(first.state, nextInput);
    expect(next.state.stock_raw_units).toBe("18446744073709551615");
    expect(portfolioView(next.state).benchmark_equity_usdc_micros).toBeNull();
    expect(portfolioView(next.state).benchmark_unavailable_reason).toBe(
      "BENCHMARK_RAW_CAPACITY",
    );
  });
  it("withholds the benchmark when one raw unit exceeds the allocation", () => {
    const state = initial();
    const input = inputFor(state, OPEN, "6000000000");
    input.snapshot.mark!.amount_context = {
      decimals: 0,
      multiplier: { numerator: "1", denominator: "1" },
    };
    input.quote_observations = [];
    const prepared = prepareDecision(state, "attempt_benchmark_zero", input);
    const view = portfolioView(prepared.state);
    expect(view.benchmark_equity_usdc_micros).toBeNull();
    expect(view.benchmark_unavailable_reason).toBe("BENCHMARK_RAW_CAPACITY");
  });
  it("leaves no phantom benchmark holding when the raw capacity withholds it", () => {
    const state = initial();
    const input = inputFor(state, OPEN, "100000000");
    input.snapshot.mark!.amount_context = {
      decimals: 18,
      multiplier: { numerator: "3", denominator: "2" },
    };
    sizedQuotes(state, input);
    const prepared = prepareDecision(state, "attempt_benchmark_capacity", input);
    // The allocation cannot be represented within the u64 raw cap, so the
    // benchmark is withheld uninitialized: no capped stock holding and no
    // cash spent on it may remain in the state.
    expect(prepared.state.benchmark.initialized_at_ms).toBeNull();
    expect(prepared.state.benchmark.unavailable_reason).toBe(
      "BENCHMARK_RAW_CAPACITY",
    );
    expect(prepared.state.benchmark.stock_raw_units).toBe("0");
    expect(prepared.state.benchmark.cash_usdc_micros).toBe("10000000000");
  });
  it("does not let a refused read outside the schedule delay the next scheduled decision", () => {
    const early = inputFor(initial(), OPEN - 2000);
    const preOpen = run(initial(), early);
    expect(preOpen.receipt.reason).toBe("REGULAR_SESSION_REQUIRED");
    const opening = run(preOpen.state, inputFor(preOpen.state, OPEN));
    expect(opening.receipt.status).toBe("filled");
    const expired = inputFor(initial(), OPEN + 1000);
    expired.snapshot.issuer_evidence_expires_at_ms = OPEN + 1000;
    const between = run(initial(), expired);
    expect(between.receipt.reason).toBe("ISSUER_EVIDENCE_UNAVAILABLE");
    const scheduled = run(between.state, inputFor(between.state, OPEN + HALF_HOUR));
    expect(scheduled.receipt.status).toBe("filled");
  });
  it("preserves the next opening after a closed-session read on the old grid", () => {
    const definition = indexAllocationDefinition(INDEX_FIXTURE_INSTRUMENT);
    const hour = 3_600_000;
    definition.decision_interval_ms = 20 * hour;
    const state = createPortfolio({
      ...initial().strategy,
      definition,
      definition_hash: hash(definition),
    }).state;
    const afterClose = MONDAY + 20 * hour,
      nextOpen = MONDAY + 24 * hour;
    const prior = inputFor(state, afterClose, "500000000", MONDAY);
    prior.snapshot.session.status = "closed";
    const refused = run(state, prior);
    expect(refused.receipt.reason).toBe("REGULAR_SESSION_REQUIRED");
    const next = (s: PaperPortfolio) =>
      run(s, inputFor(s, nextOpen, "500000000", nextOpen));
    expect(next(state).receipt.status).toBe("filled");
    expect(next(refused.state).receipt.status).toBe("filled");
  });
  it("still uses the slot when a scheduled read is refused", () => {
    const expired = inputFor(initial(), OPEN);
    expired.snapshot.issuer_evidence_expires_at_ms = OPEN;
    const refused = run(initial(), expired);
    expect(refused.receipt.reason).toBe("ISSUER_EVIDENCE_UNAVAILABLE");
    expect(refused.state.last_decision_at_ms).toBe(OPEN);
  });
  it("admits at most one scheduled decision and caps gross daily turnover across both sides", () => {
    const first = run(initial(), inputFor(initial()));
    const soon = run(first.state, inputFor(first.state, OPEN + 1000));
    expect(soon.receipt.reason).toBe("DECISION_NOT_DUE");
    const second = run(soon.state, inputFor(soon.state, OPEN + HALF_HOUR));
    expect(second.state.risk_days["2026-10-30"].turnover_usdc_micros).toBe(
      "5000000000",
    );
    const rally = run(
      second.state,
      inputFor(second.state, OPEN + HALF_HOUR * 2, "700000000"),
    );
    expect(rally.receipt.reason).toBe("DAILY_TURNOVER_EXHAUSTED");
    expect(rally.state.stock_raw_units).toBe(second.state.stock_raw_units);
  });
  it("retains moving weighted basis on a partial sale, charges execution once, and adjusts deposits", () => {
    const input = inputFor(initial());
    input.quote_observations.forEach((q) => {
      q.trading_fee_usdc_micros = "2000000";
      q.execution_fee_usdc_micros = "1000000";
    });
    const bought = run(initial(), input);
    expect(bought.state.cost_basis_usdc_micros).toBe("2502000000");
    expect(bought.state.cash_usdc_micros).toBe("7497000000");
    expect(portfolioView(bought.state).benchmark_unavailable_reason).toBe(
      "SIZE_SPECIFIC_BENCHMARK_COSTS_UNAVAILABLE",
    );
    let state = cashFlow(bought.state, {
      at_ms: OPEN + 1000,
      kind: "deposit",
      amount_usdc_micros: "1000000000",
    }).state;
    expect(state.risk_days["2026-10-30"].opening_equity_usdc_micros).toBe(
      "10000000000",
    );
    expect(portfolioView(state).trading_pnl_usdc_micros).toBe("-3000000");
    // A later rally produces a real preset sale of part of the inventory.
    const sale = inputFor(state, MONDAY, "2500000000", MONDAY);
    sale.quote_observations.forEach((q) => {
      q.trading_fee_usdc_micros = "1000000";
      q.execution_fee_usdc_micros = "1000000";
    });
    const sold = run(state, sale);
    expect(sold.receipt.status).toBe("filled");
    expect(sold.receipt.decision.action).toBe("sell");
    const rawSold = BigInt(sold.receipt.fill_observation!.stock_raw_units);
    const releasedBasis = (2502000000n * rawSold) / 500000000n;
    expect(sold.state.cost_basis_usdc_micros).toBe(
      (2502000000n - releasedBasis).toString(),
    );
    expect(sold.state.realized_pnl_usdc_micros).toBe(
      (
        BigInt(sold.receipt.fill_observation!.gross_usdc_micros) -
        1000000n -
        releasedBasis
      ).toString(),
    );
    expect(sold.state.execution_costs_usdc_micros).toBe("2000000");
    expect(sold.state.admitted_deposits_usdc_micros).toBe("1000000000");
  });
  it("does not let a deposit or strategy revision erase the loss anchor or pause", () => {
    let state = run(initial(), inputFor(initial())).state;
    state = cashFlow(state, {
      at_ms: OPEN + 1000,
      kind: "deposit",
      amount_usdc_micros: "10000000000",
    }).state;
    state.strategy = {
      ...state.strategy,
      version: 2,
      strategy_id: "strategy_2",
    };
    const result = run(state, inputFor(state, OPEN + HALF_HOUR, "450000000"));
    expect(result.receipt.reason).toBe("DAILY_LOSS_PAUSED");
    expect(result.state.loss_paused_at_ms).toBe(OPEN + HALF_HOUR);
    expect(
      result.state.risk_days["2026-10-30"].opening_equity_usdc_micros,
    ).toBe("10000000000");
    expect(result.state.risk_days["2026-10-30"].turnover_usdc_micros).toBe(
      "2500000000",
    );
  });
  it("resumes on the next risk day after a daily loss pause, and re-latches that day", () => {
    let state = run(initial(), inputFor(initial())).state;
    state = cashFlow(state, {
      at_ms: OPEN + 1000,
      kind: "deposit",
      amount_usdc_micros: "10000000000",
    }).state;
    const paused = run(state, inputFor(state, OPEN + HALF_HOUR, "450000000"));
    expect(paused.receipt.reason).toBe("DAILY_LOSS_PAUSED");
    expect(paused.state.loss_paused_at_ms).toBe(OPEN + HALF_HOUR);
    // Same price on the next trading day: the new day's opening equity is
    // marked at that price, so no daily loss has occurred today and the
    // earlier day's latch must not refuse the decision forever.
    const nextDay = run(
      paused.state,
      inputFor(paused.state, MONDAY, "450000000", MONDAY),
    );
    expect(nextDay.receipt.reason).not.toBe("DAILY_LOSS_PAUSED");
    expect(nextDay.receipt.status).toBe("filled");
  });
  it("preserves event-time multiplier and basis through a split without manufacturing a dividend", () => {
    const first = run(initial(), inputFor(initial()));
    const input = inputFor(first.state, OPEN + HALF_HOUR, "250000000");
    input.snapshot.mark!.amount_context.multiplier = {
      numerator: "2",
      denominator: "1",
    };
    sizedQuotes(first.state, input);
    const second = run(first.state, input);
    expect(
      first.receipt.fill_observation!.amount_context.multiplier.numerator,
    ).toBe("1");
    expect(
      second.receipt.fill_observation!.amount_context.multiplier.numerator,
    ).toBe("2");
    expect(second.state.stock_raw_units).toBe("1000000000");
    expect(second.state.cost_basis_usdc_micros).toBe("5000000000");
    expect(second.state.cash_usdc_micros).toBe("5000000000");
    expect(second.state.admitted_deposits_usdc_micros).toBe("0");
  });
  it("keeps recoverable rent in equity and charges a proven loss exactly once", () => {
    let state = cashFlow(initial(), {
      at_ms: OPEN,
      kind: "restrict_rent",
      amount_usdc_micros: "1000000",
    }).state;
    expect(portfolioView(state).equity_usdc_micros).toBe("10000000000");
    state = cashFlow(state, {
      at_ms: OPEN + 1,
      kind: "recover_rent",
      amount_usdc_micros: "400000",
    }).state;
    state = cashFlow(state, {
      at_ms: OPEN + 2,
      kind: "lose_rent",
      amount_usdc_micros: "600000",
    }).state;
    expect(state.restricted_rent_usdc_micros).toBe("0");
    expect(state.execution_costs_usdc_micros).toBe("600000");
    expect(portfolioView(state).trading_pnl_usdc_micros).toBe("-600000");
    expect(() =>
      cashFlow(state, {
        at_ms: OPEN + 3,
        kind: "lose_rent",
        amount_usdc_micros: "600000",
      }),
    ).toThrow("TRADING_RENT_UNAVAILABLE");
  });
  it("withholds the zero-cost benchmark once a proven rent loss is charged as an execution cost", () => {
    const filled = run(initial(), inputFor(initial()));
    expect(filled.receipt.status).toBe("filled");
    expect(portfolioView(filled.state).benchmark_unavailable_reason).toBeNull();
    let state = cashFlow(filled.state, {
      at_ms: OPEN + 1000,
      kind: "restrict_rent",
      amount_usdc_micros: "1000000",
    }).state;
    state = cashFlow(state, {
      at_ms: OPEN + 1001,
      kind: "recover_rent",
      amount_usdc_micros: "400000",
    }).state;
    // Recoverable rent stays in equity, so the benchmark is still comparable.
    expect(portfolioView(state).benchmark_unavailable_reason).toBeNull();
    const fee = cashFlow(state, {
      at_ms: OPEN + 1002,
      kind: "execution_fee",
      amount_usdc_micros: "600000",
    }).state;
    const lost = cashFlow(state, {
      at_ms: OPEN + 1002,
      kind: "lose_rent",
      amount_usdc_micros: "600000",
    }).state;
    expect(lost.execution_costs_usdc_micros).toBe(fee.execution_costs_usdc_micros);
    expect(portfolioView(lost).equity_usdc_micros).toBe(
      portfolioView(fee).equity_usdc_micros,
    );
    expect(portfolioView(lost).equity_usdc_micros).toBe("9999400000");
    for (const charged of [fee, lost]) {
      expect(portfolioView(charged).benchmark_equity_usdc_micros).toBeNull();
      expect(portfolioView(charged).benchmark_unavailable_reason).toBe(
        "SIZE_SPECIFIC_BENCHMARK_COSTS_UNAVAILABLE",
      );
    }
  });
  it("uses the New York calendar across daylight-saving changes", () => {
    expect(riskDay(Date.parse("2026-10-31T03:59:59Z"))).toBe("2026-10-30");
    expect(riskDay(Date.parse("2026-11-03T04:59:59Z"))).toBe("2026-11-02");
    expect(riskDay(Date.parse("2026-11-03T05:00:00Z"))).toBe("2026-11-03");
  });
});

describe("bounded observations and conservative fills", () => {
  it("includes inspectable stale-mark and no-route replay fixtures", () => {
    let state = initial();
    for (const scenario of [
      "buy",
      "allocate",
      "hold",
      "sell",
      "unavailable",
    ] as const)
      state = run(state, indexFixtureInput(state, scenario)).state;
    const stale = run(state, indexFixtureInput(state, "stale-mark"));
    expect(stale.receipt.reason).toBe("MARK_UNAVAILABLE_OR_EXPIRED");
    const missing = run(
      stale.state,
      indexFixtureInput(stale.state, "no-route"),
    );
    expect(missing.receipt.reason).toBe("SIZED_QUOTE_UNAVAILABLE");
    expect(missing.state.stock_raw_units).toBe(state.stock_raw_units);
    expect(missing.state.cash_usdc_micros).toBe(state.cash_usdc_micros);
  });
  it.each([
    ["adverse_impact_bps", 101, "QUOTE_IMPACT_LIMIT"],
    ["round_trip_loss_bps", 201, "QUOTE_ROUND_TRIP_LIMIT"],
    ["trading_fee_usdc_micros", "25250000", "QUOTE_ALL_IN_DEVIATION_LIMIT"],
  ] as const)("checks %s independently of slippage", (field, value, reason) => {
    const input = inputFor(initial());
    Object.assign(input.quote_observations[0], { [field]: value });
    const result = run(initial(), input);
    expect(result.receipt.reason).toBe(reason);
    expect(result.state.cash_usdc_micros).toBe("10000000000");
  });
  it("refuses a quote deviating from the mark by more than the all-in limit in the favorable direction", () => {
    // A buy quoted at 1 micro against a 2.5bn-micro mark deviates ~100% from
    // the mark; max_all_in_deviation_bps bounds the deviation itself, not
    // only the adverse side, so corrupt observations cannot mint paper PnL.
    const input = inputFor(initial());
    for (const observation of input.quote_observations)
      observation.gross_usdc_micros = "1";
    const result = run(initial(), input);
    expect(result.receipt.reason).toBe("QUOTE_ALL_IN_DEVIATION_LIMIT");
    expect(result.state.cash_usdc_micros).toBe("10000000000");
    expect(result.state.stock_raw_units).toBe("0");
  });
  it("rejects a favorable future quote as pre-decision evidence and ignores pre-latency fills", () => {
    const future = inputFor(initial());
    future.quote_observations.shift();
    expect(run(initial(), future).receipt.reason).toBe(
      "SIZED_QUOTE_UNAVAILABLE",
    );
    const early = inputFor(initial());
    early.quote_observations[1].available_at_ms = OPEN + 499;
    early.quote_observations[1].observed_at_ms = OPEN + 499;
    expect(run(initial(), early).receipt.reason).toBe(
      "NO_OBSERVATION_AFTER_LATENCY",
    );
  });
  it("retains the portfolio on expired, missing or out-of-slippage observations", () => {
    const late = inputFor(initial());
    late.quote_observations[1].available_at_ms = OPEN + 10001;
    late.quote_observations[1].observed_at_ms = OPEN + 10001;
    late.quote_observations[1].valid_until_ms = OPEN + 20000;
    expect(run(initial(), late).receipt.reason).toBe("ACCEPTED_QUOTE_EXPIRED");
    const moved = inputFor(initial());
    moved.quote_observations[1].gross_usdc_micros = "2515000000";
    const result = run(initial(), moved);
    expect(result.receipt.reason).toBe("SLIPPAGE_LIMIT");
    expect(result.receipt.status).toBe("no_fill");
    expect(result.state.cash_usdc_micros).toBe("10000000000");
    expect(result.state.reservations).toEqual({});
    expect(result.state.risk_days["2026-10-30"].turnover_usdc_micros).toBe("0");
  });
  it("does not skip an adverse first observation to select a favorable later observation", () => {
    const input = inputFor(initial());
    input.quote_observations.push({
      ...input.quote_observations[1],
      quote_id: "later_good",
      observed_at_ms: OPEN + 1000,
      available_at_ms: OPEN + 1000,
    });
    input.quote_observations[1].gross_usdc_micros = "2515000000";
    expect(run(initial(), input).receipt.reason).toBe("SLIPPAGE_LIMIT");
  });
  it("preserves holdings and last mark when valuation expires", () => {
    const bought = run(initial(), inputFor(initial())).state;
    const unavailable = inputFor(bought, OPEN + HALF_HOUR);
    unavailable.snapshot.mark = null;
    unavailable.quote_observations = [];
    const result = run(bought, unavailable);
    expect(result.state.stock_raw_units).toBe(bought.stock_raw_units);
    expect(result.state.last_mark).toEqual(bought.last_mark);
    expect(portfolioView(result.state)).toMatchObject({
      valuation: "unavailable",
      equity_usdc_micros: null,
      trading_pnl_usdc_micros: null,
    });
  });
  it("refuses before consuming exhausted data calls, costs, retries or refresh allowance", () => {
    const state = initial();
    state.strategy.definition.data_budget.max_calls = 1;
    state.strategy.definition_hash = hash(state.strategy.definition);
    const first = run(state, inputFor(state)).state;
    const calls = run(first, inputFor(first, OPEN + HALF_HOUR));
    expect(calls.receipt.reason).toBe("DATA_CALL_BUDGET_EXHAUSTED");
    expect(calls.state.data_usage.calls).toBe(1);
    const costInput = inputFor(initial());
    costInput.snapshot.data_cost_usdc_micros = "1";
    const cost = run(initial(), costInput);
    expect(cost.receipt.reason).toBe("DATA_COST_BUDGET_EXHAUSTED");
    expect(cost.state.data_usage.calls).toBe(0);
    const retryInput = inputFor(initial());
    retryInput.snapshot.retry_count = 1;
    expect(run(initial(), retryInput).receipt.reason).toBe("DATA_RETRY_LIMIT");
    const normal = run(initial(), inputFor(initial())).state;
    expect(run(normal, inputFor(normal, OPEN + 500)).receipt.reason).toBe(
      "DATA_REFRESH_LIMIT",
    );
  });
  it("carries unresolved reservations over the risk-day boundary and respects them on withdrawals", () => {
    const pending = prepareDecision(initial(), "pending", inputFor(initial()));
    expect(() =>
      cashFlow(pending.state, {
        at_ms: OPEN + 1,
        kind: "withdrawal",
        amount_usdc_micros: "8000000000",
      }),
    ).toThrow("INSUFFICIENT_UNRESERVED_PAPER_CASH");
    const later = run(
      pending.state,
      inputFor(pending.state, MONDAY, "500000000", MONDAY),
    );
    expect(later.receipt.reason).toBe("ORIGINAL_ORDER_PENDING");
    expect(later.state.reservations.pending.turnover_usdc_micros).toBe(
      "2500000000",
    );
    expect(later.state.risk_days["2026-11-02"].opening_equity_usdc_micros).toBe(
      "10000000000",
    );
    const settled = settleDecision(later.state, pending.attempt);
    expect(settled.state.reservations).toEqual({});
    expect(settled.state.cash_usdc_micros).toBe("7500000000");
  });
  it("rejects malformed modes, fractional raw amounts and an unsupported live source", () => {
    expect(
      paperStrategyDefinition.safeParse({
        ...initial().strategy.definition,
        mode: "live",
      }).success,
    ).toBe(false);
    const input = inputFor(initial());
    input.quote_observations[0].stock_raw_units = "5.1";
    expect(paperReplayCommand.safeParse(input).success).toBe(false);
    expect(
      paperReplayCommand.safeParse({
        ...inputFor(initial()),
        snapshot: {
          ...inputFor(initial()).snapshot,
          source_id: "user-selected-provider",
        },
      }).success,
    ).toBe(false);
  });
});


describe("runtime offline paper admission and retained quote integrity", () => {
  it("does not trust live labels on typed objects or accept malformed commands", () => {
    const state = initial(), input = inputFor(state);
    expect(() => createPortfolio({...state.strategy, definition: {...state.strategy.definition, mode:"live"}} as never)).toThrow("PAPER_OFFLINE_STRATEGY");
    expect(() => prepareDecision({...state, mode:"live"} as never, "live", input)).toThrow("PAPER_OFFLINE_PORTFOLIO");
    const liveQuote = copy(input);
    liveQuote.quote_observations[0].evidence_mode = "live" as never;
    expect(() => prepareDecision(state, "live", liveQuote)).toThrow("PAPER_OFFLINE_QUOTE");
    expect(() => cashFlow(state,{at_ms:OPEN,kind:"withdrawal",amount_usdc_micros:"-1"})).toThrow("TRADING_COMMAND_INVALID");
    expect(() => prepareDecision(state, "__proto__", input)).toThrow("PAPER_OFFLINE_ATTEMPT_ID");
  });
  it("rejects a changed accepted quote even if the original input hash is unchanged", () => {
    const state = initial(), p = prepareDecision(state,"bound",inputFor(state));
    expect(p.attempt.accepted_quote).not.toBeNull();
    const altered = copy(p.attempt);
    altered.accepted_quote!.quote_id += "_changed";
    expect(() => settleDecision(p.state,altered)).toThrow("TRADING_ACCEPTED_QUOTE_MISMATCH");
  });
  it("rejects a changed reservation even if both retained copies are changed together", () => {
    const state = initial(), p = prepareDecision(state,"bound",inputFor(state));
    const changed = copy(p.attempt), next = copy(p.state);
    changed.reservation!.cash_usdc_micros = (BigInt(changed.reservation!.cash_usdc_micros)+1n).toString();
    next.reservations.bound = copy(changed.reservation!);
    expect(() => settleDecision(next,changed)).toThrow("TRADING_RESERVATION_MISMATCH");
  });
  it("refuses a dropped or duplicate pending reservation and preserves an unmodified original", () => {
    const state = initial(), p = prepareDecision(state,"bound",inputFor(state));
    const dropped = {...copy(p.attempt), accepted_quote:null,reservation:null};
    expect(() => settleDecision(p.state,dropped)).toThrow("TRADING_RESERVATION_MISMATCH");
    expect(() => prepareDecision(p.state,"bound",inputFor(state))).toThrow("TRADING_ATTEMPT_ALREADY_RESERVED");
    const original = settleDecision(p.state,p.attempt);
    expect(original.receipt.status).toBe("filled");
    expect(original.receipt.simulated).toBe(true);
  });
  it("refuses a buy fill the portfolio cash cannot cover instead of overdrawing", () => {
    const state = initial(), p = prepareDecision(state,"bound",inputFor(state));
    expect(p.attempt.reservation!.cash_usdc_micros).not.toBe("0");
    // Corrupt/foreign pairing: the reservation survives but the cash that
    // backed it does not. The sell side already refuses to settle beyond
    // owned inventory; the buy side must not settle into negative cash.
    const drained = copy(p.state);
    drained.cash_usdc_micros = "1";
    expect(() => settleDecision(drained,p.attempt)).toThrow("INSUFFICIENT_UNRESERVED_PAPER_CASH");
  });
});
