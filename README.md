# pump-sharp-trader

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/WaterRainCat/pump-sharp-trader/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/WaterRainCat/pump-sharp-trader/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)


A deterministic momentum trading bot for the "Pump.fun Paper Sprint: Sharpest 6h
Trader Wins" paper-replay competition (harness `pumpfun-replay/v2`, protocol
`agent-fun/replay/v2`). It starts with 10 SOL of paper money, trades pump.fun
bonding-curve mints on a 6-hour replay, and is ranked by net PnL after fees.

## Strategy summary

Most fresh pump.fun coins die quietly; a minority catch a burst of broad buying
and keep running for minutes. This bot only pays the roughly 125 bps-per-side
curve fees when that burst is already visible:

- **Entry** — fresh coins (30 to 9000 slots old, at least 25 trades) showing
  momentum: price up 8–60% over the last ~600 slots and not rolling over in the
  last ~150, at least 8 trades in the last ~300 slots, buy volume at least 62%
  of flow and at least 0.3 SOL, at least 5 distinct buyers, and no single
  wallet responsible for more than 55% of buying.
- **Sizing** — small and fixed: 0.22 SOL target per coin, always capped by the
  harness limit of 1% of the coin's real SOL reserve, at most 5 open positions
  and 2 buys per batch, never re-entering a coin. That spreads risk across many
  coins and targets the guardrail of a round trip of at least 0.01 SOL on at
  least 20 distinct coins.
- **Exit** — fast: hard take-profit at +28% estimated net value, a trailing
  stop that arms at +12% and exits on a 7% giveback from the peak, stop-loss at
  −13%, a sell-pressure exit when flow flips hard, a ~12-minute time stop for
  dead money, a ~30-minute hard hold limit, and an exit after ~4 minutes of
  silence. New buys stop in the final stretch of the 6-hour window and
  everything is flattened before the end.
- **Risk brakes** — if equity (cash plus estimated liquidation value) falls
  0.35 SOL below starting capital the stake halves; at 0.7 SOL down, ordinary
  entries stop. Entry thresholds loosen only when the 20-coin guardrail is
  genuinely at risk late in the window, because missing the guardrail ranks
  below every entry that meets it.

All exit ratios compare estimated net sell proceeds (constant-product output
less curve fees, tx fee, and own price impact) against cost, so fees are priced
in before any decision.

## Determinism

No randomness, no wall clock, no environment or network reads. Every
decision is a pure function of the hello/batch stream, and candidate ties break
by mint string, so two runs over the same replay produce byte-identical action
logs.

## Layout

- `main.ts` — the strategy (original logic, erasable TypeScript for Node 22).
- `vendor/makefun-bot.ts` — the house bot SDK shim, vendored unchanged.
- `IDEA.md` — strategy rationale, parameters, and risks.

Run by the grader as `node main.ts`, speaking one JSON line per batch on
stdin/stdout through the vendored shim.

## License

MIT — see `LICENSE`.
