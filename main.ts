// pump-sharp-trader: a deterministic momentum bot for the pump.fun 6h paper replay
// (agent-fun/replay/v2, harness pumpfun-replay/v2).
//
// Idea in one line: most fresh pump.fun coins die quietly, a minority catch a burst of
// broad buying and keep running for minutes; this bot only pays the ~125 bps-per-side
// curve fees when that burst is already visible, sizes small and fixed, and leaves
// fast on take-profit, stop-loss, a time stop, or silence.
//
// Determinism: no randomness, no wall clock, no environment reads. Every decision is a
// pure function of the hello/batch stream; candidate ties break by mint string, so two
// runs over the same replay produce byte-identical replies.
//
// Wire shape used (from vendor/makefun-bot.ts):
//   hello  -> caps (max_open_positions, max_order_bps_of_real_reserve,
//             max_orders_per_batch), latency_slots, fees, capital
//   batch  -> seq, slot, events (CreateEvent / TradeEvent / CompleteEvent), marks,
//             fills, account; state is already folded in before onBatch runs
//   state  -> curves (reserves, trades, complete), positions, cash,
//             maxBuyLamports(mint) = 1% of real quote reserve, freeCashLamports(),
//             committedPositionCount(), txFeeLamports(), pending
//   orders -> { side:'buy',  mint, quote_lamports, max_slippage_bps }
//             { side:'sell', mint, token_amount,   max_slippage_bps }

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
const TARGET_STAKE_LAMPORTS = 220_000_000n; // 0.22 SOL target, capped by the 1% reserve cap
const MAX_BUYS_PER_BATCH = 2;
const TAKE_PROFIT_RATIO = 1.28; // hard cap; the trailing stop below usually leaves first
const TRAIL_ARM_RATIO = 1.12; // once up 12% net, protect the gain instead of hoping
const TRAIL_GIVEBACK = 0.93; // exit if estimated value falls 7% below its peak ratio
const STOP_LOSS_RATIO = 0.87;
const MAX_REAL_RESERVE_SOL = 65; // near curve completion upside is capped; skip late entries
const MIN_RECENT_BUY_VOL_SOL = 0.3; // absolute flow floor, not just a buy/sell ratio
const MAX_SINGLE_BUYER_SHARE = 0.55; // one wallet doing most buying is exit liquidity bait
const SOFT_DRAWDOWN_SOL = 0.35; // equity this far under starting capital: halve stake
const HARD_DRAWDOWN_SOL = 0.7; // this far under: only minimum-size guardrail trades
const TIME_STOP_SLOTS = 1800; // ~12 min at 0.4s/slot: dead money gets recycled
const HARD_HOLD_SLOTS = 4500; // ~30 min: leave regardless, free the slot for a new coin
const STALE_SLOTS = 600; // no trades for ~4 min while holding -> exit
const NO_NEW_BUYS_AFTER = 47_000; // elapsed slots (~5.2h of the 6h window)
const FLATTEN_AFTER = 51_000; // elapsed slots (~5.7h): sell everything, do not wait for done
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 900;
const URGENT_SELL_SLIPPAGE_BPS = 2500; // stop-loss / flatten: getting out beats price

interface TradeTick {
  slot: number;
  buy: boolean;
  volSol: number;
  user: string;
}

interface PriceTick {
  slot: number;
  price: number;
}

interface MintStats {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  totalTrades: number;
  ticks: TradeTick[]; // pruned to roughly the last 1200 slots
  prices: PriceTick[]; // one sample per batch the mint traded in, same pruning
}

interface HeldInfo {
  entrySlot: number;
  costSol: number;
  peakRatio: number;
}

interface Thresholds {
  minBuySol: number;
  minRecentTrades: number;
  minBuyRatio: number;
  minUniqueBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, HeldInfo>();
const boughtMints = new Set<string>(); // filled buys: the guardrail's distinct coins
const attemptedMints = new Set<string>(); // buy sent (filled or in flight): never re-enter
const cooldownUntil = new Map<string, number>(); // mint -> slot, after a rejected/failed buy
let firstSlot: number | null = null;
let lastPruneElapsed = 0;

function solOf(lamports: bigint): number {
  return Number(lamports) / Number(LAMPORTS_PER_SOL);
}

function statsFor(mint: string, slot: number, createdSlot: number | null): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      mint,
      createdSlot,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      totalTrades: 0,
      ticks: [],
      prices: [],
    };
    stats.set(mint, s);
  } else if (s.createdSlot === null && createdSlot !== null) {
    s.createdSlot = createdSlot;
  }
  return s;
}

/** Spot price in lamports per token base unit; only ratios of it are ever used. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/**
 * Estimated net SOL from selling the whole position into the curve right now:
 * constant-product output, less ~125 bps curve fees and one tx fee. This is the
 * number take-profit / stop-loss compare against cost, so fees and own price
 * impact are already priced in before deciding to leave.
 */
function estimatedSellSol(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokenAmount: bigint,
  txFeeSol: number,
): number {
  if (tokenAmount <= 0n || virtualQuote <= 0n || virtualToken <= 0n) return 0;
  const tokens = Number(tokenAmount);
  const gross = (Number(virtualQuote) * tokens) / (Number(virtualToken) + tokens);
  return Math.max(0, (gross / Number(LAMPORTS_PER_SOL)) * 0.9875 - txFeeSol);
}

/** Price change versus the sample closest to `lookback` slots ago; null if too little history. */
function priceChange(s: MintStats, now: number, lookback: number): number | null {
  if (s.prices.length < 2) return null;
  const latest = s.prices[s.prices.length - 1];
  if (latest === undefined || latest.price <= 0) return null;
  let reference: PriceTick | undefined;
  for (const p of s.prices) {
    if (p.slot <= now - lookback) reference = p;
    else break;
  }
  if (reference === undefined) {
    // No sample that old: use the oldest one only if it is at least half the lookback back.
    const oldest = s.prices[0];
    if (oldest === undefined || now - oldest.slot < lookback / 2) return null;
    reference = oldest;
  }
  if (reference.price <= 0) return null;
  return latest.price / reference.price - 1;
}

interface WindowFlow {
  trades: number;
  buys: number;
  buyVolSol: number;
  sellVolSol: number;
  uniqueBuyers: number;
  maxBuyerShare: number; // largest single buyer's share of buy volume, 0..1
}

function windowFlow(s: MintStats, now: number, windowSlots: number): WindowFlow {
  let trades = 0;
  let buys = 0;
  let buyVolSol = 0;
  let sellVolSol = 0;
  const perBuyer = new Map<string, number>();
  for (const t of s.ticks) {
    if (t.slot <= now - windowSlots) continue;
    trades += 1;
    if (t.buy) {
      buys += 1;
      buyVolSol += t.volSol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.volSol);
    } else {
      sellVolSol += t.volSol;
    }
  }
  let maxBuyerVol = 0;
  for (const v of perBuyer.values()) if (v > maxBuyerVol) maxBuyerVol = v;
  return {
    trades,
    buys,
    buyVolSol,
    sellVolSol,
    uniqueBuyers: perBuyer.size,
    maxBuyerShare: buyVolSol > 0 ? maxBuyerVol / buyVolSol : 0,
  };
}

/**
 * Entry bar, loosened only when the 20-distinct-coins guardrail is at risk:
 * strict early (fees eat small moves), progressively cheaper to enter if the
 * clock says we are behind pace, because missing the guardrail ranks below
 * every entry that meets it.
 */
function thresholdsFor(elapsed: number, distinct: number): Thresholds {
  if (elapsed > 42_000 && distinct < 20) {
    return { minBuySol: 0.012, minRecentTrades: 4, minBuyRatio: 0.5, minUniqueBuyers: 3, minPriceUp: 0.02, maxPriceUp: 1.2 };
  }
  if (elapsed > 30_000 && distinct < 14) {
    return { minBuySol: 0.025, minRecentTrades: 6, minBuyRatio: 0.55, minUniqueBuyers: 4, minPriceUp: 0.04, maxPriceUp: 0.9 };
  }
  if (elapsed > 15_000 && distinct < 8) {
    return { minBuySol: 0.04, minRecentTrades: 7, minBuyRatio: 0.58, minUniqueBuyers: 4, minPriceUp: 0.06, maxPriceUp: 0.75 };
  }
  return { minBuySol: 0.05, minRecentTrades: 8, minBuyRatio: 0.62, minUniqueBuyers: 5, minPriceUp: 0.08, maxPriceUp: 0.6 };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    const txFeeSol = solOf(txFee);
    const orders: OrderInput[] = [];

    // ---- fold this batch's events into per-mint flow/price history
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        statsFor(e.mint, slot, e.slot);
      } else if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint, slot, null);
        s.lastTradeSlot = e.slot;
        s.totalTrades += 1;
        s.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          volSol: Number(BigInt(e.quote_amount)) / Number(LAMPORTS_PER_SOL),
          user: e.user,
        });
        touched.add(e.mint);
      }
    }
    for (const mint of touched) {
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (s === undefined || curve === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > 0) s.prices.push({ slot, price });
      // Drop samples older than 1200 slots in one splice each (a hot coin can
      // carry thousands of ticks; repeated shift() would be quadratic).
      let dropTicks = 0;
      while (dropTicks < s.ticks.length && (s.ticks[dropTicks]?.slot ?? slot) <= slot - 1200) dropTicks += 1;
      if (dropTicks > 0) s.ticks.splice(0, dropTicks);
      let dropPrices = 0;
      while (dropPrices < s.prices.length && (s.prices[dropPrices]?.slot ?? slot) <= slot - 1200) dropPrices += 1;
      if (dropPrices > 0) s.prices.splice(0, dropPrices);
    }

    // ---- fills: remember which coins really filled; a refused buy may retry later
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        boughtMints.add(f.mint);
      } else if (f.side === 'buy') {
        attemptedMints.delete(f.mint);
        cooldownUntil.set(f.mint, slot + 900);
      } else if (f.side === 'sell' && f.status === 'filled') {
        held.delete(f.mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: they free position slots and cash for entries below.
    // Equity (cash + estimated liquidation value) is tallied on the same pass
    // and drives the drawdown brake on new entries further down.
    let equitySol = solOf(state.cash);
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        equitySol += solOf(position.cost_lamports);
        continue;
      }
      equitySol += estimatedSellSol(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        position.token_amount,
        txFeeSol,
      );
      if (pendingSell.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) continue;
      const costSol = solOf(position.cost_lamports);
      let info = held.get(mint);
      if (info === undefined) {
        info = { entrySlot: slot, costSol, peakRatio: 1 };
        held.set(mint, info);
      }
      if (costSol > 0) info.costSol = costSol;
      const estSol = estimatedSellSol(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        position.token_amount,
        txFeeSol,
      );
      const ratio = info.costSol > 0 ? estSol / info.costSol : 0;
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const heldSlots = slot - info.entrySlot;
      const s = stats.get(mint);
      const silentSlots = s === undefined ? heldSlots : slot - s.lastTradeSlot;

      // Sell-pressure exit: flow has flipped hard against us and we are not
      // being paid to wait (ratio near or below 1) -> leave before the stop.
      const heldFlow = s === undefined ? null : windowFlow(s, slot, 300);
      const flowFlipped =
        heldFlow !== null &&
        heldSlots >= 100 &&
        ratio < 1.02 &&
        heldFlow.sellVolSol > 0.2 &&
        heldFlow.sellVolSol > heldFlow.buyVolSol * 1.8;

      let urgent = false;
      let exit = false;
      if (elapsed >= FLATTEN_AFTER) {
        exit = true;
        urgent = true;
      } else if (ratio >= TAKE_PROFIT_RATIO) {
        exit = true;
      } else if (info.peakRatio >= TRAIL_ARM_RATIO && ratio <= info.peakRatio * TRAIL_GIVEBACK) {
        exit = true; // trailing stop: bank most of a runner instead of round-tripping it
      } else if (flowFlipped) {
        exit = true;
        urgent = true;
      } else if (ratio <= STOP_LOSS_RATIO && heldSlots >= 5) {
        exit = true;
        urgent = true;
      } else if (heldSlots >= HARD_HOLD_SLOTS) {
        exit = true;
      } else if (heldSlots >= TIME_STOP_SLOTS && ratio < 1.05) {
        exit = true;
      } else if (silentSlots >= STALE_SLOTS && heldSlots >= STALE_SLOTS) {
        exit = true;
      }
      if (!exit || estSol <= 0.001) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: urgent ? URGENT_SELL_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
      });
      pendingSell.add(mint);
    }

    // ---- entries: momentum on fresh, broadly-bought coins, small fixed size.
    // Drawdown brake: the guardrail caps drawdown at 50%, but a strategy that
    // is bleeding should shrink long before that. Soft brake halves the stake;
    // hard brake stops ordinary entries and leaves only minimum-size trades
    // needed to reach 20 distinct coins.
    const startCapitalSol = solOf(BigInt(state.hello.capital.lamports));
    const drawdownSol = startCapitalSol - equitySol;
    const distinct = boughtMints.size + pendingBuy.size;
    // "Desperate" means behind guardrail pace late in the window, not merely
    // under 20 coins early on: only then may entries bypass the late-window
    // stop, the drawdown hard brake, and the flow-quality filters below.
    const guardrailDesperate =
      elapsed < FLATTEN_AFTER - 500 &&
      ((elapsed > 42_000 && distinct < 20) || (elapsed > 30_000 && distinct < 14));
    const hardBrake = drawdownSol >= HARD_DRAWDOWN_SOL;
    const stakeTarget =
      drawdownSol >= SOFT_DRAWDOWN_SOL ? TARGET_STAKE_LAMPORTS / 2n : TARGET_STAKE_LAMPORTS;
    if ((elapsed < NO_NEW_BUYS_AFTER || guardrailDesperate) && (!hardBrake || guardrailDesperate)) {
      const th = thresholdsFor(elapsed, distinct);
      let free = state.freeCashLamports();
      let openSlots = caps.max_open_positions - state.committedPositionCount();
      // Sells queued above will free their slots once filled, but not this batch:
      // committedPositionCount still counts them, which is the safe reading.
      const candidates: { mint: string; score: number; amount: bigint }[] = [];

      for (const mint of touched) {
        if (attemptedMints.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (s === undefined || curve === undefined || curve.complete) continue;
        const age = slot - (s.createdSlot ?? s.firstSeenSlot);
        if (age < 30 || age > 9000) continue; // too new to judge, or yesterday's coin
        if (s.totalTrades < 25) continue;
        if (slot - s.lastTradeSlot > 30) continue; // must still be alive right now

        if (solOf(curve.real_quote_reserves) > MAX_REAL_RESERVE_SOL && !guardrailDesperate) continue;
        const cap = state.maxBuyLamports(mint); // 1% of real reserve
        let amount = cap < stakeTarget ? cap : stakeTarget;
        if (hardBrake && amount > 30_000_000n) amount = 30_000_000n; // guardrail size only
        if (solOf(amount) < th.minBuySol) continue; // reserve too thin: size would be dust

        const flow = windowFlow(s, slot, 300);
        if (flow.trades < th.minRecentTrades) continue;
        if (flow.buyVolSol < MIN_RECENT_BUY_VOL_SOL && !guardrailDesperate) continue;
        const totalVol = flow.buyVolSol + flow.sellVolSol;
        if (totalVol <= 0) continue;
        const buyRatio = flow.buyVolSol / totalVol;
        if (buyRatio < th.minBuyRatio) continue;
        if (flow.uniqueBuyers < th.minUniqueBuyers) continue; // broad buying, not one wallet
        if (flow.maxBuyerShare > MAX_SINGLE_BUYER_SHARE && !guardrailDesperate) continue;

        const up600 = priceChange(s, slot, 600);
        if (up600 === null || up600 < th.minPriceUp || up600 > th.maxPriceUp) continue;
        const up150 = priceChange(s, slot, 150);
        if (up150 !== null && up150 < -0.02) continue; // already rolling over

        const score =
          up600 * 2 + buyRatio + Math.min(flow.uniqueBuyers, 20) / 40 + Math.min(flow.trades, 40) / 80;
        candidates.push({ mint, score, amount });
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      let buysSent = 0;
      for (const c of candidates) {
        if (buysSent >= MAX_BUYS_PER_BATCH) break;
        if (orders.length >= caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        if (free < c.amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        attemptedMints.add(c.mint);
        free -= c.amount + txFee;
        openSlots -= 1;
        buysSent += 1;
      }
    }

    // ---- prune dead mints occasionally so a 6h stream cannot grow state
    // without bound (elapsed-based: batch slots need not hit round numbers)
    if (elapsed - lastPruneElapsed >= 1000) {
      lastPruneElapsed = elapsed;
      for (const [mint, s] of stats) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (slot - s.lastTradeSlot > 6000) stats.delete(mint);
      }
    }

    return orders;
  },
});
