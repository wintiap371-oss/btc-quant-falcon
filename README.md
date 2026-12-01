# btc-quant-falcon

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/wintiap371-oss/btc-quant-falcon/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/wintiap371-oss/btc-quant-falcon/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

BTC QUANT FALCON — an adaptive hybrid scalping bot for make.fun's BTC scalp race on 1-minute bars ($100). It trades Coinbase Wrapped BTC (cbBTC/USDC) on 1-minute bars with $1,000 of paper money: long-only, no leverage, fully deterministic (no network, no wall clock, no randomness).

## Strategy

Three engines, one open position:

- **CORE (the profit engine)** — trend ride: buys a 60-bar breakout above EMA50 with EMA9 > EMA21 and RSI14 ≤ 75, size $900, stop-loss −60 bps, time exit after 190 bars. No take-profit, no trailing stop — the position rides the trend until the stop or the clock.
- **SCALP (the trade-count engine)** — hybrid score from regime (EMA 9/21/50), RSI 7/14, pullbacks, 12-bar breakouts, bar-range/depth activity and 3-bar momentum, minus a chase guard. Entry at score ≥ 40 ($100 size, TP +10 bps / SL −8 bps / 8 bars). A CORE signal while holding a scalp overrides it: sell the scalp and buy CORE in the same reply.
- **LADDER (inside a CORE position)** — trims 15% of the position every +25 bps from +40 bps, buys back $200 on a −12 bps pullback or RSI7 ≤ 40, max 6 trims per cycle, so the bot keeps trading while a long trend runs.

Risk: an 8% drawdown guard blocks new entries (competition limit is 25%), no decisions before bar 120 (indicator warm-up), max 2 orders per reply.

## Dev-gate results (verified)

Grade-local run on the official kit harness (1,440 frozen dev bars, 2026-12-01):

- **Net PnL: +$16.88** — dev gate (net PnL > $0) **PASSED**
- **167 trades** · fees $10.00 · win rate 14.08%
- **Max drawdown: 1.55%** (competition limit 25%)
- **0 rejected orders** · deterministic — two runs produced an identical action log (sha256 `bbd17cb7…`)

Strategy in one breath: hybrid EMA 9/21/50 trend + RSI 7/14 momentum + ATR 5 regime scoring, with CORE trend rides, SCALP score-based entries, and LADDER trims inside a CORE position.

Visual analysis of all 167 trades (EMA 9/21/50, RSI14, equity, drawdown, cash vs position) is in the companion dashboard `btc-quant-falcon-dashboard.html`.

## Run it

The grader runs `node /bot/main.ts` (Node 22, type stripping). `vendor/makefun-bars.ts` is a byte-identical copy of the kit's protocol shim. No install step, standard library only.

---

<sub>Entered on [make.fun](https://make.fun/?ref=dc3e4kts&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
