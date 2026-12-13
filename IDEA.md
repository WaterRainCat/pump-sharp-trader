# IDEA — pump-sharp-trader

## Competition shape

- 10 SOL paper capital, 6-hour pump.fun bonding-curve replay recorded after
  entries close; ranked by net PnL after fees, must finish above 0 to be paid.
- Guardrails: a round trip of at least 0.01 SOL on at least 20 distinct coins,
  maximum drawdown at most 50%.
- Caps: at most 5 open positions, each batch's buys on one coin at most 1% of
  that coin's real SOL reserve, at most 16 orders per batch, 2-slot latency.
- Fees: about 95 bps protocol + 30 bps creator per side, plus a small fixed tx
  fee per order, plus a seeded share of failed transactions.
- Deterministic: the entry runs twice and the action logs must match byte for
  byte, so no randomness, wall clock, or environment input.

## Rationale

The fee load is the central fact: roughly 2.5% round trip in curve fees alone
means small, frequent, signal-free trades bleed out. The bot therefore trades
only when a move is already meaningful, and sizes so that no single coin can
hurt the book:

1. **Momentum with breadth.** Entry requires price up 8–60% over ~600 slots
   (~4 minutes), not rolling over over ~150 slots, heavy recent flow (≥8 trades
   and ≥0.3 SOL of buys in ~300 slots, ≥62% buy share), ≥5 distinct buyers, and
   no buyer over 55% of buy volume. Breadth filters out one-wallet pumps where
   a late entrant is simply the exit liquidity; the 60% ceiling avoids chasing
   a vertical blowoff that latency (2 slots) makes uncatchable anyway.
2. **Fresh but proven.** Coins must be 30–9000 slots old with ≥25 trades and a
   trade in the last 30 slots. The 1%-of-reserve order cap doubles as a
   liquidity filter: the 0.05 SOL minimum buy implies at least ~5 SOL of real
   reserve, so dust curves that cannot absorb an exit are never entered. Coins
   above 65 SOL real reserve are skipped — near curve completion the remaining
   upside is capped.
3. **Small fixed size, many coins.** 0.22 SOL target (capped by the 1% rule),
   ≤5 concurrent, ≤2 buys per batch, never re-enter a coin. Maximum deployed
   capital is about 1.1 SOL, so even a string of stop-losses cannot approach
   the 50% drawdown guardrail, while turnover across distinct coins clears the
   20-coin bar with room to spare.
4. **Exits priced net of fees.** Every exit compares estimated net liquidation
   value (constant-product output − ~125 bps fees − tx fee − own impact)
   against cost. Hard take-profit +28%; trailing stop arms at +12% and exits
   on a 7% giveback from peak, so runners are banked rather than round-tripped;
   stop-loss −13%; sell-pressure exit when recent sell volume exceeds 1.8× buy
   volume while not in profit; ~12-minute time stop if not up 5%; ~30-minute
   hard hold; exit after ~4 minutes without a trade. Slippage tolerance is
   700 bps on buys, 900 bps on ordinary sells, 2500 bps when getting out
   matters more than price (stop-loss, flow flip, final flatten).
5. **Guardrail pacing.** Thresholds loosen in steps only if distinct coins are
   behind pace late (under 8 after ~15k slots, under 14 after ~30k, under 20
   after ~42k), down to a 0.012 SOL minimum buy. Missing the 20-coin bar ranks
   below every entry that meets it, so late loosening is worth more than the
   marginal trade quality it gives up. New buys stop after ~47k elapsed slots
   (~5.2h) unless behind guardrail pace, and everything flattens at ~51k
   (~5.7h) rather than relying on the harness end-of-data flatten.
6. **Drawdown brakes.** Equity is marked every batch. Down 0.35 SOL from start:
   stake halves. Down 0.7 SOL: ordinary entries stop; only minimum-size
   guardrail trades remain. A bleeding strategy shrinks instead of doubling
   down, well before the 50% guardrail is relevant.

## Parameters

| Parameter | Value |
| --- | --- |
| Target stake | 0.22 SOL (≤1% of real reserve, ≥0.05 SOL to enter) |
| Max open positions / buys per batch | 5 (harness cap) / 2 |
| Entry age window | 30–9000 slots, ≥25 trades, traded within 30 slots |
| Momentum | +8% to +60% over 600 slots, ≥−2% over 150 slots |
| Flow (300 slots) | ≥8 trades, ≥0.3 SOL buys, ≥62% buy share, ≥5 buyers, ≤55% single buyer |
| Real reserve window | ~5–65 SOL (via min buy and explicit ceiling) |
| Take-profit / trailing | +28% hard; arm +12%, exit at 93% of peak ratio |
| Stop-loss | −13% estimated net |
| Time stops | 1800 slots if <+5%, 4500 slots hard, 600 slots silent |
| Slippage | buy 700 bps, sell 900 bps, urgent sell 2500 bps |
| End of window | no new buys after 47k elapsed slots, flatten at 51k |
| Drawdown brakes | halve stake at −0.35 SOL equity, stop at −0.7 SOL |

Slot-to-time conversions assume ~0.4 s per Solana slot; the logic itself works
purely in slots, so it does not depend on that assumption.

## Risks

- **Momentum may not persist.** Pump.fun bursts often reverse within minutes;
  the trailing stop, flow-flip exit, and small size limit the damage, but a
  window with no follow-through can still finish below 0 after fees, which
  pays nothing.
- **Entry is deliberately late.** Requiring ~5 SOL of real reserve and visible
  momentum means missing the earliest, steepest part of a move and sometimes
  buying near a local top; the price-up ceiling and rollover check mitigate
  but do not eliminate this.
- **Liquidity illusion.** Real reserve can leave quickly; the estimated sell
  value assumes the current curve, and 2-slot latency plus other sellers can
  make the actual fill worse. Urgent-exit slippage tolerance accepts that
  trade-off explicitly.
- **Guardrail tension.** If few coins qualify, late loosening forces weaker
  trades at minimum size; that is a deliberate exchange of a small expected
  loss for guardrail eligibility.
- **Sample risk.** The final window is unseen 6-hour data; parameters are set
  from the fee/cap structure rather than fitted to any sample, which reduces
  overfitting but leaves genuine variance in the result.
- **Failed/rejected orders.** A seeded share of transactions fail and buys can
  be rejected for slippage; rejected buys cool down for 900 slots and may
  retry, and position/cash accounting always reads the harness state rather
  than assuming fills.
