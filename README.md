# Solana 1H Bar Paper Sprint — Breadth-Gated Relative Strength

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/muskabc/solana-1h-bar-paper-dec23/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/muskabc/solana-1h-bar-paper-dec23/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-replay/v1`): 72 hourly bars, seven Solana symbols (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF), 10,000 USDC paper capital, long-only, 25%
per-symbol cap, fills at the next bar's open with fees, slippage and
pool-depth impact. Ranked by net PnL; a prize requires beating the
equal-weight buy-and-hold baseline, with guardrails of at least 8 trades
and at most 25% maximum drawdown.

## Strategy

Buy-and-hold is fully invested from the first fill, so this bot tries to
beat it three ways: hold cash when the whole complex is falling,
concentrate in the symbols that are actually leading, and refuse to churn
(a round trip costs roughly 30bps before pool impact).

- **Slow cadence.** Rebalances every 12 hours, moving only part-way
  (65%) toward target weights, with a per-symbol no-trade band so small
  deltas never pay fees. Sell proceeds fund a buy-only top-up the next
  bar, capped at what the sells freed.
- **Cross-sectional ranking.** Each symbol is scored by
  volatility-normalised log returns over 12/24/48h (a Sharpe-like
  ranking, so a calm +2% can outrank a wild +3%), nudged by where the
  latest close sits inside its bar and penalised for distance below its
  recent high. Incumbents get a hysteresis bonus so rank flips between
  near-equal names don't generate trades.
- **Sizing.** The top five names get weights from a soft ranking curve,
  tilted toward lower realised volatility (risk-parity flavour), capped
  at 24% each.
- **Breadth gate.** Gross exposure follows market breadth and the median
  symbol's trend: near-fully invested when most names are rising, down
  to a small fraction when they fall together — cash is the only hedge
  in a long-only book. Gross moves at most 22 points per rebalance so a
  one-day bounce can't whipsaw the book back to fully invested.
- **Cold start.** With no warm-up history the first deployment is an
  equal basket across all seven symbols (close to the benchmark) and
  tilting starts once history exists; with warm-up bars the ranking is
  used from the first scored bar.
- **End of window.** No new trades in the last few bars: a late buy pays
  fee plus impact for an hour of exposure, and the end-of-window
  flattening is the cheapest exit, so late selling is pointless too.
- **Trade-count floor.** If fills are still short of the 8-trade
  guardrail by mid-window (a perfectly flat market can otherwise
  produce almost no rebalancing), small top-up trades are forced until
  the count is safely clear.

Deterministic: no clock, no environment, no randomness, no network.
Pure Node standard library via the vendored `vendor/makefun-bars.ts` shim.

## Development-window check

Backtested locally against the kit's dev dataset (136 hourly bars, a
broad downtrend) over five overlapping 72-bar scored windows with
different warm-up lengths, simulating next-open fills with fee,
slippage and pool impact. The bot beat equal-weight buy-and-hold in
four of the five windows (margins roughly +$5 to +$192 on $10,000;
one flat window trailed by about $72, mostly trading costs), with
25–39 trades and maximum drawdown of 1.4–8.2% versus buy-and-hold's
2.1–10.9%. These are overlapping slices of one past regime, not a
promise about the forward window — the parameters were chosen for
low turnover and regime robustness rather than fitted to this data.
An earlier 6-hour-cadence version churned 73–89 trades and trailed
buy-and-hold in most windows, which is why the cadence, hysteresis
and partial-adjustment rules above exist.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout:
one JSON `hello` line, then one `batch` line per bar, replying with one
JSON line of orders per batch. Diagnostics, if any, go to stderr.
