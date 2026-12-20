[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/pimeen-cloud/ol-solhourly-entry/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/pimeen-cloud/ol-solhourly-entry/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

# Hourly Solana Trading Bot

An automated hourly trading bot for the make.fun "Hourly Solana Trading Bot
Sprint" competition. It trades $10,000 of paper money across seven Solana
assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on hourly bars,
speaking the `agent-fun/bars-replay/v1` line protocol through the vendored
SDK shim in `vendor/makefun-bars.ts`. Entry point: `main.ts` (Node 22+,
TypeScript as written, no dependencies).

## Strategy

Regime-timed equal weight with a mild momentum tilt:

- **Start fully invested, equal weight** on the first tradable bar — the same
  start as buy-and-hold, the baseline an entry must beat, so an immediate
  rally is never missed while waiting for a signal.
- **Rebalance every 12 bars only.** In backtests, hourly and 6-hourly
  rotation lost decisively: the 10 bps fee, 5 bps modelled slippage and
  constant-product price impact (roughly 3–18 bps at these sizes) plus
  whipsaw overwhelm any hourly signal among seven highly correlated assets.
- **Trend score** per asset: trailing 12-bar log return divided by trailing
  24-bar hourly volatility. The median score across the universe is the
  market regime:
  - median < −0.3 → risk off: sell everything, hold cash;
  - median > +0.2 → risk on: fully invested;
  - in between → keep the current gross exposure (hysteresis against churn).
- **Weights** start from equal weight and tilt gently toward stronger
  trends: proportional to `exp(0.25 × clipped score)`, floored at 4% and
  capped at 25% of equity per asset. Concentrated top-3/top-4 momentum
  backtested worse than this mild tilt; the edge is mostly the cash timing.
- **No-trade band** of 1.5% of equity keeps turnover and costs low, while
  the scheduled rebalances still produce far more than the required
  8 trades even in a flat tape.
- **Drawdown circuit breaker:** if equity falls 18% below its running peak,
  the book is flattened immediately and stays in cash until a scheduled
  rebalance sees a risk-on regime, keeping the 25% maximum-drawdown
  guardrail comfortably out of reach.

The bot is deterministic: no clock, no randomness, no network, no
environment reads. Sells carry a wide slippage cap so exits always fill;
buys are capped at 10% and sized against cash on hand only (sell proceeds
never fund a same-bar buy).

## Backtest results

Local grading with the competition kit (`grade-local`, process driver) on
the published dev window (136 hourly bars):

| Bot | Net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This bot | −$239.56 | 43 | 4.16% |
| Buy-and-hold baseline | −$869.34 | 7 | 10.92% |

Guardrails met (≥8 trades, drawdown ≤25%), zero rejected orders, and the
two grading executions reproduced byte for byte.

Robustness was checked beyond the single dev path: the strategy was also
simulated (fees, slippage and pool impact modelled) on seven overlapping
72-bar slices of the dev window and on a sign-mirrored copy of the data as
an up-tape check. It beat buy-and-hold in 5 of 7 original slices and 4 of 7
mirrored slices, with worst simulated drawdown about 12%. Parameters were
chosen for robustness across those slices rather than fit to any one path;
the final window is future data, so these numbers are indicative only.

## License

MIT — see `LICENSE`.
