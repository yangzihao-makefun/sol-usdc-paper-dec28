// Hourly SOL/USDC paper challenge: breakout entries, trailing exits.
//
// Buy-and-hold is the baseline to beat, so the bot only owns
// the market while the market is proving itself: a close above
// the highest close of the previous 24 bars opens a position,
// sized at half the cash (the other half waits for a second
// symbol or a better entry). Each position carries a trailing
// stop 6% below its highest close since entry, checked every
// bar, so a trend that rolls over is exited before it gives
// the whole move back. No leverage, no shorts, no clock, no
// randomness: the same bars always produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BREAKOUT = 24;      // bars in the breakout window
const TRAIL_BPS = 600n;   // trailing stop: 6% below the peak
const MAX_HOLDINGS = 2;   // at most two concurrent breakouts
const SLIPPAGE_BPS = 250; // generous but not a blank cheque

// Close history per symbol, indexed by batch sequence, plus
// the peak close seen since each position was opened.
const closes = new Map<string, (bigint | null)[]>();
const peaks = new Map<string, bigint>();

function record(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    if (!closes.has(symbol)) closes.set(symbol, []);
    const bar = state.latest.get(symbol);
    const close =
      bar !== undefined && state.seq >= 0 ? BigInt(bar.c) : null;
    closes.get(symbol)![state.seq] = close;
    if (close !== null && state.positions.has(symbol)) {
      const peak = peaks.get(symbol);
      if (peak === undefined || close > peak) peaks.set(symbol, close);
    }
  }
}

// Highest close of the BREAKOUT bars before seq (not including
// seq itself, so today must beat yesterday's ceiling). Null
// if any bar in the window is missing.
function ceiling(symbol: string, seq: number): bigint | null {
  const series = closes.get(symbol)!;
  let hi: bigint | null = null;
  for (let i = seq - BREAKOUT; i < seq; i++) {
    const value = series[i];
    if (value === null || value === undefined) return null;
    if (hi === null || value > hi) hi = value;
  }
  return hi;
}

await runBars({
  onBatch(state) {
    record(state);
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];

    // Exits first: any holding that has fallen TRAIL_BPS below
    // its peak since entry is sold whole, this bar.
    for (const [symbol, position] of state.positions) {
      const series = closes.get(symbol)!;
      const now = series[state.seq];
      const peak = peaks.get(symbol);
      if (now == null || peak === undefined || position.qty <= 0n) continue;
      if (now * 10_000n <= peak * (10_000n - TRAIL_BPS)) {
        orders.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        peaks.delete(symbol);
      }
    }
    // A sell's proceeds never fund a buy in the same reply, so
    // on an exit bar the bot simply banks the cash and waits.
    if (orders.length > 0) return orders;

    // Entries: fresh breakouts only, while slots remain.
    const held = new Set(state.positions.keys());
    const slots = Math.min(
      MAX_HOLDINGS,
      state.hello.caps.max_open_positions,
      state.hello.caps.max_orders_per_bar,
    ) - held.size;
    if (slots <= 0 || state.cash <= 0n) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const weightCap =
      (state.equity * BigInt(state.hello.caps.max_weight_bps)) / 10_000n;
    // Half the cash per entry, capped by the weight limit.
    const share = state.cash / 2n;
    const notional = share < weightCap ? share : weightCap;
    if (notional < minNotional) return [];

    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= slots) break;
      if (held.has(symbol)) continue;
      const series = closes.get(symbol)!;
      const now = series[state.seq];
      const top = ceiling(symbol, state.seq);
      if (now == null || top === null) continue;
      if (now <= top) continue;  // no breakout, no position
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      peaks.set(symbol, now);
    }
    return orders;
  },
});

// Revision note: the first version used a fixed stop below the
// entry price, which exits winners early. Trailing 6% below
// the peak since entry lets a real trend run while still
// banking most of the move when it rolls over.
