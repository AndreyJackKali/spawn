import { assert, hash } from "../common";
import { multiplyRatios, rawToScaledQuantity } from "../stock-assets/amounts";
import type { ExactRatio } from "../stock-assets/contracts";
import type {
  PaperDecision,
  PaperMark,
  PaperPortfolio,
  PaperQuoteObservation,
  PaperReplayCommand,
  PaperSnapshot,
  PaperStrategyDefinition,
  RiskDay,
} from "./contracts";
import {
  assertPaperPortfolioBoundary, assertPaperReplayBoundary, assertPaperQuoteBoundary,
  assertPaperSnapshotBoundary,
} from "./paper-input-boundary.mjs";

const BPS = 10000n;
export const MAX_STOCK_RAW_UNITS = (1n << 64n) - 1n;
export const floorRatio = (r: ExactRatio): bigint =>
  BigInt(r.numerator) / BigInt(r.denominator);
export const ceilRatio = (r: ExactRatio): bigint =>
  (BigInt(r.numerator) + BigInt(r.denominator) - 1n) / BigInt(r.denominator);
export const min = (...values: bigint[]) =>
  values.reduce((a, b) => (a < b ? a : b));
export const max = (a: bigint, b: bigint) => (a > b ? a : b);
export const add = (a: string, b: string | bigint) =>
  (BigInt(a) + BigInt(b)).toString();
export function markedValue(raw: string, mark: PaperMark): ExactRatio {
  return multiplyRatios(
    rawToScaledQuantity(raw, mark.amount_context),
    mark.price_usdc_micros_per_scaled_unit,
  );
}
export function rawForNotional(
  notional: bigint,
  mark: PaperMark,
  capacity = MAX_STOCK_RAW_UNITS,
): string {
  assert(
    capacity >= 0n && capacity <= MAX_STOCK_RAW_UNITS,
    "TRADING_RAW_CAPACITY_INVALID",
    500,
  );
  assert(notional >= 0n, "TRADING_RAW_NOTIONAL_INVALID", 500);
  const unit = markedValue("1", mark);
  assert(BigInt(unit.numerator) > 0n, "TRADING_RAW_NOTIONAL_INVALID", 500);
  return min(
    capacity,
    (notional * BigInt(unit.denominator)) / BigInt(unit.numerator),
  ).toString();
}
export function riskDay(at: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(at));
  const get = (kind: string) => parts.find((p) => p.type === kind)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export function equityAtLastMark(state: PaperPortfolio): bigint {
  assert(
    state.stock_raw_units === "0" || state.last_mark,
    "TRADING_VALUATION_UNAVAILABLE",
    409,
  );
  return (
    BigInt(state.cash_usdc_micros) +
    BigInt(state.restricted_rent_usdc_micros) +
    (state.last_mark
      ? floorRatio(markedValue(state.stock_raw_units, state.last_mark))
      : 0n)
  );
}
export function openRiskDay(state: PaperPortfolio, at: number): RiskDay {
  const day = riskDay(at);
  // Called before the new mark or cash flow. A fresh deposit cannot enlarge this anchor.
  return (state.risk_days[day] ??= {
    day,
    opening_equity_usdc_micros: equityAtLastMark(state).toString(),
    deposits_usdc_micros: "0",
    withdrawals_usdc_micros: "0",
    turnover_usdc_micros: "0",
  });
}
export function held(
  state: PaperPortfolio,
  kind: "cash_usdc_micros" | "stock_raw_units" | "turnover_usdc_micros",
): bigint {
  // Unresolved reservations count even when their original risk day has ended.
  return Object.values(state.reservations).reduce(
    (sum, r) => sum + BigInt(r[kind]),
    0n,
  );
}
export function markIsFresh(
  mark: PaperMark | null,
  at: number,
  strategy: PaperStrategyDefinition,
): mark is PaperMark {
  return (
    !!mark &&
    mark.observed_at_ms <= at &&
    at - mark.observed_at_ms <= strategy.mark_max_age_ms &&
    mark.valid_until_ms >= at
  );
}
function stop(
  action: "hold" | "refuse",
  reason: string,
  equity: string | null = null,
  weight: number | null = null,
): PaperDecision {
  return {
    action,
    reason,
    stock_raw_units: "0",
    mark_notional_usdc_micros: "0",
    equity_usdc_micros: equity,
    weight_bps: weight,
  };
}
export function dataAdmission(
  state: PaperPortfolio,
  snapshot: PaperSnapshot,
  at: number,
): string | null {
  assertPaperPortfolioBoundary(state);
  assertPaperSnapshotBoundary(snapshot);
  const budget = state.strategy.definition.data_budget;
  if (
    snapshot.source_id !== budget.source_id ||
    snapshot.endpoint !== budget.endpoint
  )
    return "DATA_SOURCE_NOT_ADMITTED";
  if (snapshot.retry_count > budget.max_retries) return "DATA_RETRY_LIMIT";
  const calls = 1 + snapshot.retry_count;
  if (state.data_usage.calls + calls > budget.max_calls)
    return "DATA_CALL_BUDGET_EXHAUSTED";
  if (
    BigInt(state.data_usage.cost_usdc_micros) +
      BigInt(snapshot.data_cost_usdc_micros) >
    BigInt(budget.max_cost_usdc_micros)
  )
    return "DATA_COST_BUDGET_EXHAUSTED";
  if (
    state.data_usage.last_read_at_ms !== null &&
    at - state.data_usage.last_read_at_ms < budget.min_refresh_ms
  )
    return "DATA_REFRESH_LIMIT";
  return null;
}
export function decide(
  state: PaperPortfolio,
  input: PaperReplayCommand,
): PaperDecision {
  assertPaperPortfolioBoundary(state);
  assertPaperReplayBoundary(input);
  const { snapshot, decision_at_ms: at } = input;
  const s = state.strategy.definition;
  if (hash(snapshot.instrument) !== hash(state.instrument))
    return stop("refuse", "INSTRUMENT_MISMATCH");
  if (snapshot.observed_at_ms > at)
    return stop("refuse", "SNAPSHOT_NOT_YET_AVAILABLE");
  if (
    snapshot.issuer_status !== "eligible" ||
    snapshot.issuer_evidence_expires_at_ms <= at
  )
    return stop("refuse", "ISSUER_EVIDENCE_UNAVAILABLE");
  const session = snapshot.session;
  if (
    !session.verified ||
    session.status !== "regular" ||
    session.opens_at_ms > at ||
    session.closes_at_ms <= at ||
    riskDay(session.opens_at_ms) !== riskDay(at)
  )
    return stop("refuse", "REGULAR_SESSION_REQUIRED");
  if (!markIsFresh(snapshot.mark, at, s))
    return stop("refuse", "MARK_UNAVAILABLE_OR_EXPIRED");
  if (
    state.last_decision_at_ms !== null &&
    at - state.last_decision_at_ms < s.decision_interval_ms
  )
    return stop("hold", "DECISION_NOT_DUE");
  if ((at - session.opens_at_ms) % s.decision_interval_ms !== 0)
    return stop("hold", "DECISION_NOT_DUE");
  const mark = snapshot.mark;
  const stock = markedValue(state.stock_raw_units, mark);
  const d = BigInt(stock.denominator),
    n = BigInt(stock.numerator);
  const equityNumerator =
    (BigInt(state.cash_usdc_micros) +
      BigInt(state.restricted_rent_usdc_micros)) *
      d +
    n;
  if (equityNumerator <= 0n) return stop("refuse", "NO_APPROVED_EQUITY");
  const equity = equityNumerator / d;
  const weight = Number((n * BPS) / equityNumerator);
  const day = state.risk_days[riskDay(at)];
  const adjustedNumerator =
    equityNumerator -
    BigInt(day.deposits_usdc_micros) * d +
    BigInt(day.withdrawals_usdc_micros) * d;
  const opening = BigInt(day.opening_equity_usdc_micros);
  // The latch is for the risk day that tripped it: opening equity and
  // turnover already reset per risk day, so a pause from an earlier day
  // must not refuse every later day (nothing ever clears the timestamp).
  // Within the day it still latches, so a recovery cannot resume trading.
  if (
    (state.loss_paused_at_ms !== null &&
      riskDay(state.loss_paused_at_ms) === riskDay(at)) ||
    (opening > 0n &&
      (opening * d - adjustedNumerator) * BPS >=
        opening * d * BigInt(s.daily_loss_bps))
  )
    return stop("refuse", "DAILY_LOSS_PAUSED", equity.toString(), weight);
  const below = n * BPS < equityNumerator * BigInt(s.lower_weight_bps);
  const above = n * BPS > equityNumerator * BigInt(s.upper_weight_bps);
  if (!below && !above)
    return stop("hold", "WITHIN_ALLOCATION_BAND", equity.toString(), weight);
  const side = below ? "buy" : "sell";
  const signedTarget = equityNumerator * BigInt(s.target_weight_bps) - n * BPS;
  const desired =
    (signedTarget < 0n ? -signedTarget : signedTarget) / (BPS * d);
  const orderLimit = (opening * BigInt(s.max_order_bps)) / BPS;
  const remainingTurnover = max(
    0n,
    (opening * BigInt(s.daily_turnover_bps)) / BPS -
      BigInt(day.turnover_usdc_micros) -
      held(state, "turnover_usdc_micros"),
  );
  const available =
    side === "buy"
      ? BigInt(state.cash_usdc_micros) - held(state, "cash_usdc_micros")
      : floorRatio(
          markedValue(
            (
              BigInt(state.stock_raw_units) - held(state, "stock_raw_units")
            ).toString(),
            mark,
          ),
        );
  const stockRaw = rawForNotional(
    min(desired, orderLimit, remainingTurnover, max(0n, available)),
    mark,
    side === "buy"
      ? MAX_STOCK_RAW_UNITS - BigInt(state.stock_raw_units)
      : BigInt(state.stock_raw_units) - held(state, "stock_raw_units"),
  );
  const notional = floorRatio(markedValue(stockRaw, mark));
  if (notional < BigInt(s.minimum_order_usdc_micros) || stockRaw === "0")
    return stop(
      "hold",
      remainingTurnover === 0n
        ? "DAILY_TURNOVER_EXHAUSTED"
        : "BELOW_MINIMUM_ORDER",
      equity.toString(),
      weight,
    );
  return {
    action: side,
    reason: "REBALANCE_TO_TARGET",
    stock_raw_units: stockRaw,
    mark_notional_usdc_micros: notional.toString(),
    equity_usdc_micros: equity.toString(),
    weight_bps: weight,
  };
}
export function quoteCash(q: PaperQuoteObservation): bigint {
  const gross = BigInt(q.gross_usdc_micros),
    fee = BigInt(q.trading_fee_usdc_micros),
    execution = BigInt(q.execution_fee_usdc_micros);
  return q.side === "buy" ? gross + fee + execution : gross - fee - execution;
}
export function quoteFailure(
  state: PaperPortfolio,
  input: PaperReplayCommand,
  decision: PaperDecision,
  q: PaperQuoteObservation,
  at: number,
): string | null {
  assertPaperPortfolioBoundary(state);
  assertPaperReplayBoundary(input);
  assertPaperQuoteBoundary(q);
  const s = state.strategy.definition,
    mark = input.snapshot.mark;
  const snapshot = input.snapshot,
    session = snapshot.session;
  if (
    snapshot.issuer_status !== "eligible" ||
    snapshot.issuer_evidence_expires_at_ms <= at
  )
    return "ISSUER_EVIDENCE_UNAVAILABLE";
  if (
    !session.verified ||
    session.status !== "regular" ||
    session.opens_at_ms > at ||
    session.closes_at_ms <= at ||
    riskDay(session.opens_at_ms) !== riskDay(at)
  )
    return "REGULAR_SESSION_REQUIRED";
  if (!mark || !markIsFresh(mark, at, s)) return "MARK_UNAVAILABLE_OR_EXPIRED";
  if (
    q.snapshot_id !== input.snapshot.snapshot_id ||
    q.side !== decision.action ||
    q.stock_raw_units !== decision.stock_raw_units ||
    hash(q.amount_context) !== hash(mark.amount_context)
  )
    return "QUOTE_SCOPE_MISMATCH";
  if (
    q.available_at_ms > at ||
    q.observed_at_ms > at ||
    at - q.observed_at_ms > s.quote_max_age_ms ||
    q.valid_until_ms < at
  )
    return "QUOTE_UNAVAILABLE_OR_EXPIRED";
  if (q.adverse_impact_bps > s.max_adverse_impact_bps)
    return "QUOTE_IMPACT_LIMIT";
  if (q.round_trip_loss_bps > s.max_round_trip_loss_bps)
    return "QUOTE_ROUND_TRIP_LIMIT";
  const value = markedValue(q.stock_raw_units, mark);
  const n = BigInt(value.numerator),
    d = BigInt(value.denominator);
  const cash = quoteCash(q);
  if (cash <= 0n) return "QUOTE_NONPOSITIVE_PROCEEDS";
  const adverse = q.side === "buy" ? cash * d - n : n - cash * d;
  // The limit bounds the all-in deviation from the mark itself: a quote
  // deviating far in the favorable direction is corrupt observation data
  // that would mint paper PnL, not a fill to accept.
  const deviation = adverse < 0n ? -adverse : adverse;
  if (deviation * BPS > n * BigInt(s.max_all_in_deviation_bps))
    return "QUOTE_ALL_IN_DEVIATION_LIMIT";
  return null;
}
export function admissionFailure(
  state: PaperPortfolio,
  input: PaperReplayCommand,
  decision: PaperDecision,
  q: PaperQuoteObservation,
): string | null {
  const failure = quoteFailure(state, input, decision, q, input.decision_at_ms);
  if (failure) return failure;
  if (q.side === "buy") {
    const reserve =
      (quoteCash(q) *
        (BPS + BigInt(state.strategy.definition.max_slippage_bps)) +
        BPS -
        1n) /
      BPS;
    if (
      reserve >
      BigInt(state.cash_usdc_micros) - held(state, "cash_usdc_micros")
    )
      return "INSUFFICIENT_UNRESERVED_PAPER_CASH";
    const mark = input.snapshot.mark!;
    const stock = markedValue(
      add(state.stock_raw_units, q.stock_raw_units),
      mark,
    );
    const d = BigInt(stock.denominator),
      n = BigInt(stock.numerator);
    const afterEquity =
      (BigInt(state.cash_usdc_micros) -
        reserve +
        BigInt(state.restricted_rent_usdc_micros)) *
        d +
      n;
    if (
      n * BPS >
      afterEquity * BigInt(state.strategy.definition.max_position_bps)
    )
      return "POSITION_LIMIT";
  }
  return null;
}
export function portfolioView(state: PaperPortfolio, at?: number) {
  assertPaperPortfolioBoundary(state);
  at ??= state.as_of_ms;
  const s = state.strategy.definition;
  const qualified =
    state.stock_raw_units === "0" || markIsFresh(state.last_mark, at, s);
  const equity = qualified ? equityAtLastMark(state) : null;
  const stock =
    qualified && state.last_mark
      ? floorRatio(markedValue(state.stock_raw_units, state.last_mark))
      : qualified
        ? 0n
        : null;
  const benchmarkQualified =
    state.benchmark.stock_raw_units === "0" ||
    markIsFresh(state.last_mark, at, s);
  const benchmark =
    benchmarkQualified && state.benchmark.initialized_at_ms !== null
      ? BigInt(state.benchmark.cash_usdc_micros) +
        (state.benchmark.stock_raw_units === "0"
          ? 0n
          : floorRatio(
              markedValue(state.benchmark.stock_raw_units, state.last_mark!),
            ))
      : null;
  return {
    mode: "paper" as const,
    evidence_mode: "fixture" as const,
    numeraire: "USDC" as const,
    valuation: qualified ? ("available" as const) : ("unavailable" as const),
    // A copy, not the state's own mark: a caller writing through the view
    // (repricing the mark it was handed) must not rewrite the valuation
    // every later view and decision reads from the state.
    last_mark: state.last_mark ? structuredClone(state.last_mark) : null,
    mark_age_ms: state.last_mark
      ? max(0n, BigInt(at - state.last_mark.observed_at_ms)).toString()
      : null,
    equity_usdc_micros: equity?.toString() ?? null,
    trading_pnl_usdc_micros:
      equity === null
        ? null
        : (
            equity -
            BigInt(state.initial_equity_usdc_micros) -
            BigInt(state.admitted_deposits_usdc_micros) +
            BigInt(state.owner_withdrawals_usdc_micros)
          ).toString(),
    unrealized_pnl_usdc_micros:
      stock === null
        ? null
        : (stock - BigInt(state.cost_basis_usdc_micros)).toString(),
    realized_pnl_usdc_micros: state.realized_pnl_usdc_micros,
    execution_costs_usdc_micros: state.execution_costs_usdc_micros,
    benchmark_equity_usdc_micros: benchmark?.toString() ?? null,
    benchmark_assumptions:
      "Separate 50/50 buy-and-hold simulation; zero trading and execution costs; same admitted cash flows and event-time units.",
    benchmark_unavailable_reason:
      state.benchmark.unavailable_reason ??
      (state.benchmark.initialized_at_ms === null
        ? "BENCHMARK_NOT_STARTED"
        : benchmarkQualified
          ? null
          : "MARK_UNAVAILABLE_OR_EXPIRED"),
    operating_costs: "separate" as const,
    creator_fees: "excluded" as const,
  };
}
