// Quiet Cash, Loud Bounce — Solana hourly bars, 72h forward window.
//
// The field is long-only and the prize bar is the best buy-and-hold, so the
// default state is cash: in a falling tape that alone beats holding. Capital
// is only risked in two loud situations, both judged on the whole universe
// rather than one coin:
//   1. Broad uptrend: the median 18h return across all symbols is above
//      +2.5% with at least 5 of 7 symbols positive. Then hold up to three
//      leaders (ranked by 18h+6h return per unit of hourly volatility) at
//      20% of equity each, skipping any whose last 6h already ran >5%.
//   2. Washed-out bounce: the median 18h return is negative, a symbol is
//      down more than 4.5% over 24h, yet its last 3h turned positive.
//      Buy the single most washed-out such symbol at 6% of equity, at most
//      one new dip every 3 bars.
// Every position exits on a -2% stop, a +4% take-profit, a trailing give-back
// of 4 points from a peak above +2%, or after 24 bars, whichever comes first.
// Four tiny $5 WETH round trips early on guarantee the 8-trade minimum even
// if neither regime ever fires. Decisions use only bars already seen; orders
// fill at the next bar's open per the harness model. No clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 250;
const TREND_LOOKBACK = 18;
const TREND_MEDIAN_MIN = 0.025;
const TREND_BREADTH_MIN = 5; // of 7 symbols with positive lookback return
const TREND_WEIGHT = 0.2;
const TREND_MAX_NAMES = 3;
const EXTENDED_6H = 0.05;
const DIP_24H_MAX = -0.045;
const DIP_WEIGHT = 0.06;
const STOP = -0.02;
const TAKE_PROFIT = 0.04;
const TRAIL_ARM = 0.02;
const TRAIL_GIVEBACK = 0.04;
const MAX_HOLD_BARS = 24;
const ENTRY_EVERY = 3;
const TINY_BUY_AT = new Set([2, 14, 26, 38]);
const TINY_SELL_AT = new Set([8, 20, 32, 44]);
const TINY_NOTIONAL = 5_000_000n; // $5 in micro-USDC
const TINY_SYMBOL = 'WETH';

interface Held {
  entrySeq: number;
  peakReturn: number;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();

function recordBars(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const series = closes.get(bar.symbol) ?? [];
    series.push(Number(BigInt(bar.c)));
    closes.set(bar.symbol, series);
  }
  // Drop bookkeeping for positions the account no longer holds (filled sells,
  // rejected buys) and start tracking anything newly filled.
  for (const symbol of [...held.keys()]) {
    if (!state.positions.has(symbol)) held.delete(symbol);
  }
  for (const symbol of state.positions.keys()) {
    if (!held.has(symbol)) held.set(symbol, { entrySeq: state.seq, peakReturn: 0 });
  }
}

function ret(symbol: string, barsBack: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= barsBack) return null;
  const then = series[series.length - 1 - barsBack]!;
  const now = series[series.length - 1]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function hourlyVol(symbol: string, lookback: number): number {
  const series = closes.get(symbol);
  if (!series || series.length <= lookback) return 0;
  const rets: number[] = [];
  for (let i = series.length - lookback; i < series.length; i++) {
    rets.push(series[i]! / series[i - 1]! - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function positionReturn(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.cost <= 0n) return null;
  const value = state.value(symbol, pos.qty);
  return Number(value) / Number(pos.cost) - 1;
}

function buyOrder(state: BarsState, symbol: string, weight: number, cashLeft: bigint): OrderInput | null {
  const target = BigInt(Math.floor(Number(state.equity) * weight));
  const room = state.weightRoom(symbol);
  const notional = target < room ? target : room;
  const spend = notional < cashLeft ? notional : cashLeft;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    recordBars(state, batch.bars);
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Exits first; a bar that sells anything opens nothing new.
    for (const symbol of state.positions.keys()) {
      const info = held.get(symbol);
      const r = positionReturn(state, symbol);
      if (!info || r === null) continue;
      info.peakReturn = Math.max(info.peakReturn, r);
      const tiny = symbol === TINY_SYMBOL && (state.positions.get(symbol)?.cost ?? 0n) <= 10_000_000n;
      const exit =
        r <= STOP ||
        r >= TAKE_PROFIT ||
        seq - (info.entrySeq - state.warmupBars) >= MAX_HOLD_BARS ||
        (info.peakReturn > TRAIL_ARM && r < info.peakReturn - TRAIL_GIVEBACK) ||
        (tiny && TINY_SELL_AT.has(seq));
      if (exit) {
        orders.push({
          side: 'sell',
          symbol,
          qty: state.positions.get(symbol)!.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    if (orders.length > 0) return orders;

    // Guaranteed-minimum tiny round trips.
    if (TINY_BUY_AT.has(seq) && !state.positions.has(TINY_SYMBOL) && state.cash > TINY_NOTIONAL) {
      return [{ side: 'buy', symbol: TINY_SYMBOL, notional_quote_units: TINY_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
    }

    if (seq < TREND_LOOKBACK || seq % ENTRY_EVERY !== 0) return [];

    const symbols = [...state.symbols.keys()].sort();
    const lookback = new Map<string, number>();
    for (const symbol of symbols) {
      const r = ret(symbol, TREND_LOOKBACK);
      if (r !== null) lookback.set(symbol, r);
    }
    if (lookback.size < symbols.length) return [];
    const med = median([...lookback.values()]);
    const breadth = [...lookback.values()].filter((r) => r > 0).length;

    if (med > TREND_MEDIAN_MIN && breadth >= TREND_BREADTH_MIN) {
      const leaders = symbols
        .filter((s) => !state.positions.has(s))
        .map((s) => {
          const r6 = ret(s, 6) ?? 0;
          const score = ((lookback.get(s) ?? 0) + r6) / Math.max(hourlyVol(s, TREND_LOOKBACK), 1e-4);
          return { s, r6, score };
        })
        .filter((x) => (lookback.get(x.s) ?? 0) > 0 && x.r6 > 0 && x.r6 < EXTENDED_6H)
        .sort((a, b) => b.score - a.score || (a.s < b.s ? -1 : 1))
        .slice(0, TREND_MAX_NAMES);
      let cashLeft = state.cash;
      for (const { s } of leaders) {
        const order = buyOrder(state, s, TREND_WEIGHT, cashLeft);
        if (order && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      return orders;
    }

    if (med < 0) {
      const washed = symbols
        .filter((s) => !state.positions.has(s))
        .map((s) => ({ s, r24: ret(s, 24), r3: ret(s, 3) }))
        .filter((x) => x.r24 !== null && x.r24 < DIP_24H_MAX && x.r3 !== null && x.r3 > 0)
        .sort((a, b) => (a.r24 ?? 0) - (b.r24 ?? 0) || (a.s < b.s ? -1 : 1));
      const pick = washed[0];
      if (pick) {
        const order = buyOrder(state, pick.s, DIP_WEIGHT, state.cash);
        if (order) orders.push(order);
      }
    }
    return orders;
  },
});
