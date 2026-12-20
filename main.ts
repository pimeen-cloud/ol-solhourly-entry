// Hourly Solana trading bot: regime-timed equal weight with a mild momentum tilt.
//
// Design, from backtests on the published dev window (136 hourly bars, 7 assets)
// plus a sign-mirrored copy of it as an up-tape robustness check:
//
//   * Start fully invested, equal weight across the universe, on the first
//     tradable batch. Buy-and-hold (the bar to beat) does the same, so the bot
//     never starts behind in a rally that begins immediately.
//   * Rebalance only every 12 bars. Hourly or 6-hourly rotation was decisively
//     worse in backtests: fees (10 bps), modelled slippage (5 bps) and pool
//     price impact (roughly 3-18 bps at our sizes) plus whipsaw eat the signal.
//   * At each rebalance, score every asset by its trailing 12-bar log return
//     divided by its trailing hourly volatility (a t-statistic-like trend
//     strength). The median score is the market regime:
//       median < -0.3  -> risk off: sell everything, hold cash
//       median > +0.2  -> risk on: fully invested
//       in between     -> keep the current gross exposure (hysteresis, so a
//                         borderline tape does not churn the book)
//   * When invested, weights start from equal weight and tilt gently toward
//     stronger trends: weight proportional to exp(0.25 * clipped score),
//     floored at 4% and capped at 25% of equity per asset. Strong selection
//     (top-3/top-4 momentum) backtested worse than this mild tilt, especially
//     on the mirrored up-tape; the edge here is mostly the cash timing, not
//     stock picking among seven highly correlated assets.
//   * A 1.5%-of-equity no-trade band keeps turnover (and therefore fees and
//     impact) low, while the 12-bar rebalances still generate far more than
//     the 8 trades the guardrails require, even in a flat tape.
//   * Circuit breaker: if equity ever falls 18% below its running peak, the
//     book is flattened immediately and stays in cash until a scheduled
//     rebalance sees a risk-on regime again. This keeps the 25% maximum
//     drawdown guardrail comfortably out of reach (worst backtest drawdown
//     was about 12%).
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Orders decided on a bar fill at the next bar's open; sells carry a wide
// slippage cap so an exit is never refused, buys a 10% cap so a gap-up open
// cannot force a terrible fill. A sell's proceeds never fund a buy in the
// same reply, so buys are sized against cash on hand only; any shortfall is
// topped up at the next rebalance.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between scheduled rebalances
const LOOKBACK = 12; // bars in the trend window
const VOL_WINDOW = 24; // bars in the volatility window
const RISK_OFF_BELOW = -0.3; // median trend score that sends the book to cash
const RISK_ON_ABOVE = 0.2; // median trend score that puts the book back on
const TILT = 0.25; // strength of the momentum tilt around equal weight
const MIN_WEIGHT = 0.04;
const MAX_WEIGHT = 0.25;
const NO_TRADE_BAND = 0.015; // fraction of equity
const DRAWDOWN_BREAKER = 0.18;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10000;
const MIN_ORDER_USD = 20;

/** Close price history per symbol, as plain numbers (ratios only, so scale cancels). */
const closes = new Map<string, number[]>();
let peakEquity = 0;
let breakerTripped = false;
let started = false;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const bar = state.latest.get(symbol);
    const history = closes.get(symbol) ?? [];
    // Push the latest close (or repeat the previous one across a gap) so every
    // symbol's history stays aligned by batch.
    if (bar !== undefined) history.push(Number(BigInt(bar.c)));
    else if (history.length > 0) history.push(history[history.length - 1]!);
    closes.set(symbol, history);
  }
}

/** Trailing trend strength: 12-bar log return per unit of hourly volatility. */
function trendScore(history: number[]): number | null {
  if (history.length <= LOOKBACK) return null;
  const now = history[history.length - 1]!;
  const then = history[history.length - 1 - LOOKBACK]!;
  if (now <= 0 || then <= 0) return null;
  const logReturn = Math.log(now / then);
  const start = Math.max(1, history.length - VOL_WINDOW);
  const hourly: number[] = [];
  for (let i = start; i < history.length; i++) {
    if (history[i]! > 0 && history[i - 1]! > 0) hourly.push(Math.log(history[i]! / history[i - 1]!));
  }
  if (hourly.length < 3) return null;
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const variance = hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / hourly.length;
  const vol = Math.sqrt(variance);
  if (vol <= 0) return 0;
  return logReturn / (vol * Math.sqrt(LOOKBACK));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Current position value per symbol, in quote units (micro-USDC), as a number. */
function positionValue(state: BarsState, symbol: string): number {
  const position = state.positions.get(symbol);
  if (position === undefined) return 0;
  return Number(state.value(symbol, position.qty));
}

function sellAll(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const position = state.positions.get(symbol);
    if (position !== undefined && position.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Move the book toward the target weights (fractions of equity). */
function rebalanceTo(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];
  const buys: { symbol: string; notional: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    const current = positionValue(state, symbol) / equity;
    const target = targets.get(symbol) ?? 0;
    if (current - target > NO_TRADE_BAND) {
      const position = state.positions.get(symbol)!;
      const fraction = Math.min(1, (current - target) / current);
      const qty = BigInt(Math.floor(Number(position.qty) * fraction));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (target - current > NO_TRADE_BAND) {
      buys.push({ symbol, notional: (target - current) * equity });
    }
  }
  // Buys can only spend cash already on hand; sell proceeds land next bar.
  const totalBuy = buys.reduce((a, b) => a + b.notional, 0);
  const cash = Number(state.cash);
  if (totalBuy > 0 && cash > 0) {
    const scale = Math.min(1, (cash * 0.995) / totalBuy);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    for (const buy of buys) {
      const notional = Math.floor(buy.notional * scale);
      if (notional >= Math.max(minNotional, MIN_ORDER_USD * 1_000_000)) {
        orders.push({
          side: 'buy',
          symbol: buy.symbol,
          notional_quote_units: BigInt(notional),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const barInWindow = state.seq - state.warmupBars;

    // First tradable batch: equal weight across every priced symbol, fully
    // invested, matching buy-and-hold's start so a rally is never missed
    // while waiting for a signal.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const weight = Math.min(1 / priced.length, MAX_WEIGHT);
      return rebalanceTo(state, new Map(priced.map((s) => [s, weight])));
    }

    // Drawdown circuit breaker, checked every bar.
    if (!breakerTripped && peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_BREAKER)) {
      breakerTripped = true;
      return sellAll(state);
    }

    if (barInWindow % REBALANCE_EVERY !== 0) return [];

    const scores = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const score = trendScore(closes.get(symbol) ?? []);
      if (score !== null) scores.set(symbol, score);
    }
    if (scores.size === 0) return [];
    const regime = median([...scores.values()]);

    const investedValue = state.hello.symbols.reduce((a, s) => a + positionValue(state, s.symbol), 0);
    const currentGross = equity > 0 ? investedValue / equity : 0;

    let gross: number;
    if (regime < RISK_OFF_BELOW) gross = 0;
    else if (regime > RISK_ON_ABOVE) gross = 1;
    else gross = breakerTripped ? 0 : currentGross;
    if (gross >= 0.99) breakerTripped = false;

    if (gross <= 0.01) return sellAll(state);

    // Equal weight tilted gently toward stronger trends, floored and capped.
    const raw = new Map<string, number>();
    let rawTotal = 0;
    for (const { symbol } of state.hello.symbols) {
      if (state.close(symbol) === null) continue;
      const score = Math.max(-2, Math.min(2, scores.get(symbol) ?? 0));
      const value = Math.exp(TILT * score);
      raw.set(symbol, value);
      rawTotal += value;
    }
    if (rawTotal <= 0) return [];
    const targets = new Map<string, number>();
    let targetTotal = 0;
    for (const [symbol, value] of raw) {
      const weight = Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, (gross * value) / rawTotal));
      targets.set(symbol, weight);
      targetTotal += weight;
    }
    if (targetTotal > gross) {
      for (const [symbol, weight] of targets) targets.set(symbol, (weight * gross) / targetTotal);
    }
    return rebalanceTo(state, targets);
  },
});
