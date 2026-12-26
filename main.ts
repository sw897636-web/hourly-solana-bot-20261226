// Hourly Solana momentum bot for make.fun bars-replay/v1 (paper trading only).
//
// Strategy, deliberately plain and round-numbered so it does not depend on any
// one dev window:
//   - Every 12 hourly bars score each symbol by the plain average of its
//     6h, 12h and 24h returns, using only lookbacks the history so far
//     actually contains. The first decision waits until 12h of history
//     exists (immediately, if a warm-up supplied it), so no trade is ever
//     placed on a single 6h return alone.
//   - Hold the top 4 scorers at a 24% of equity target each. A new symbol
//     needs a score above +0.2% to enter; a held symbol is kept while its
//     score stays above -0.2% (hysteresis against boundary flapping).
//   - Exposure governor: when the equal-weight universe return over the
//     longest available lookback is negative, or portfolio drawdown from its
//     peak exceeds 8%, all targets halve. All seven tokens share Solana
//     beta, so gross exposure is the real risk dial for the 25% drawdown
//     guardrail.
//   - If nothing qualifies, hold the top 2 scorers at 6% each as a small
//     defensive probe instead of sitting fully in cash.
//   - Hard stop: a position whose close is 8% below its average entry cost
//     is sold in full, checked every bar; a stopped symbol cannot re-enter
//     for 24 bars (no stop-and-rebuy churn loop).
//   - A sell's proceeds cannot fund a buy in the same reply, so a rebalance
//     sells first and sends its buys on the next batch.
//   - Adjustments smaller than 50 USDC are skipped to save fees.
// No randomness, no clock, no network: two runs produce identical orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const TARGET_WEIGHT = 0.24;
const PROBE_N = 2;
const PROBE_WEIGHT = 0.06;
const ENTER_SCORE = 0.002;
const KEEP_SCORE = -0.002;
const STOP_FRACTION = 0.92;
const COOLDOWN_BARS = 24;
const REBALANCE_EVERY = 12;
const MIN_HISTORY_BARS = 13;
const MIN_ADJUST_USDC = 50;
const MAX_SLIPPAGE_BPS = 100;
const LOOKBACKS = [6, 12, 24];

const closes = new Map<string, number[]>();
const stoppedAt = new Map<string, number>();
let peakEquity = 0;
let pendingTargets: Map<string, number> | null = null;

function priceOf(state: { symbols: Map<string, { price_scale: number }> }, symbol: string, raw: bigint): number {
  const meta = state.symbols.get(symbol);
  return Number(raw) / 10 ** (meta ? meta.price_scale : 0);
}

function scoreOf(symbol: string): number | null {
  const history = closes.get(symbol);
  if (!history || history.length < 7) return null;
  const last = history[history.length - 1];
  let sum = 0;
  let used = 0;
  for (const lookback of LOOKBACKS) {
    if (history.length > lookback) {
      sum += last / history[history.length - 1 - lookback] - 1;
      used += 1;
    }
  }
  return used === 0 ? null : sum / used;
}

function universeReturn(): number {
  let sum = 0;
  let used = 0;
  for (const symbol of closes.keys()) {
    const history = closes.get(symbol);
    if (!history) continue;
    for (const lookback of [24, 12, 6]) {
      if (history.length > lookback) {
        sum += history[history.length - 1] / history[history.length - 1 - lookback] - 1;
        used += 1;
        break;
      }
    }
  }
  return used === 0 ? 0 : sum / used;
}

await runBars({
  onBatch(state) {
    for (const bar of state.latest.values()) {
      if (bar.t === state.t) {
        const list = closes.get(bar.symbol) ?? [];
        list.push(priceOf(state, bar.symbol, BigInt(bar.c)));
        closes.set(bar.symbol, list);
      }
    }
    const equityUsdc = Number(state.equity) / 1e6;
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    if (state.warmingUp) return [];

    const age = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Hard stops first, every bar.
    const stoppedNow = new Set<string>();
    for (const [symbol, position] of state.positions) {
      const meta = state.symbols.get(symbol);
      const closeRaw = state.close(symbol);
      if (!meta || closeRaw === null || position.qty === 0n) continue;
      const entryPrice = (Number(position.cost) / 1e6) / (Number(position.qty) / 10 ** meta.qty_scale);
      const closePrice = priceOf(state, symbol, closeRaw);
      if (entryPrice > 0 && closePrice < entryPrice * STOP_FRACTION) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stoppedAt.set(symbol, state.seq);
        stoppedNow.add(symbol);
      }
    }
    if (orders.length > 0) {
      pendingTargets = null;
      return orders;
    }

    const barsSeen = Math.max(0, ...[...closes.values()].map((list) => list.length));
    const isRebalance = barsSeen >= MIN_HISTORY_BARS && (barsSeen - MIN_HISTORY_BARS) % REBALANCE_EVERY === 0;
    if (isRebalance) {
      const scored: Array<{ symbol: string; score: number }> = [];
      for (const symbol of state.symbols.keys()) {
        const score = scoreOf(symbol);
        if (score !== null) scored.push({ symbol, score });
      }
      scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

      const drawdown = peakEquity > 0 ? 1 - equityUsdc / peakEquity : 0;
      const governor = universeReturn() < 0 || drawdown > 0.08 ? 0.5 : 1;

      const targets = new Map<string, number>();
      for (const entry of scored) {
        if (targets.size >= TOP_N) break;
        const cooled = state.seq - (stoppedAt.get(entry.symbol) ?? -1000000) < COOLDOWN_BARS;
        if (cooled) continue;
        const held = state.positions.has(entry.symbol);
        if (entry.score > ENTER_SCORE || (held && entry.score > KEEP_SCORE)) {
          targets.set(entry.symbol, TARGET_WEIGHT * governor);
        }
      }
      if (targets.size === 0) {
        for (const entry of scored) {
          if (targets.size >= PROBE_N) break;
          const cooled = state.seq - (stoppedAt.get(entry.symbol) ?? -1000000) < COOLDOWN_BARS;
          if (!cooled) targets.set(entry.symbol, PROBE_WEIGHT);
        }
      }

      // Sell everything outside the target set, trim overweight positions.
      for (const [symbol, position] of state.positions) {
        const valueUsdc = Number(state.value(symbol, position.qty)) / 1e6;
        const targetUsdc = (targets.get(symbol) ?? 0) * equityUsdc;
        if (valueUsdc - targetUsdc > MIN_ADJUST_USDC) {
          const excessFraction = Math.min(1, (valueUsdc - targetUsdc) / valueUsdc);
          const qty = excessFraction >= 0.999
            ? position.qty
            : BigInt(Math.floor(Number(position.qty) * excessFraction));
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      pendingTargets = targets;
      if (orders.length > 0) return orders;
      // Nothing to sell: fall through and buy on this same batch.
    }

    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      let cashUsdc = Number(state.cash) / 1e6;
      for (const [symbol, weight] of targets) {
        const position = state.positions.get(symbol);
        const valueUsdc = position ? Number(state.value(symbol, position.qty)) / 1e6 : 0;
        const roomUsdc = Math.min(weight * equityUsdc - valueUsdc, Number(state.weightRoom(symbol)) / 1e6);
        const spendUsdc = Math.min(roomUsdc, cashUsdc * 0.99);
        const minBuyUsdc = Math.max(MIN_ADJUST_USDC, Number(state.hello.fees.min_notional_quote_units) / 1e6);
        if (spendUsdc > minBuyUsdc) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spendUsdc * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashUsdc -= spendUsdc;
        }
      }
    }
    return orders;
  },
});
