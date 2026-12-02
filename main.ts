// SlowTide: a patient rotation bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX)
// on 1-minute bars, long only, starting from 1,000 USDC of paper money.
//
// Why patient: a round trip here costs roughly 30-40 bps (10 bps fee + 5 bps modelled
// slippage on each side, plus price impact), while a typical 1-minute move in these
// pools is only a couple of bps. Fast signals churn fees away. SlowTide therefore
// trades on a 4-hour horizon and only when the move on offer is worth paying for.
//
// Two entry styles share one position per symbol:
//
//   1. Momentum rotation (the core, 30% of equity per name). Every 60 bars the four
//      symbols are ranked by their trailing 240-bar (4-hour) return. The bot holds
//      the top three whose 240-bar return is still positive; a held name that falls
//      out of that set is sold in full, and a name that comes in is bought up to the
//      30% target. When nothing has a positive 4-hour return the bot sits in cash,
//      which is what keeps drawdowns small when the whole tape is falling.
//
//   2. Dip entries (the satellite, 6% of equity per name). Between rebalances, a
//      symbol the bot is flat on is bought small when its close falls 0.5% below its
//      60-bar EMA while its 4-hour return is no worse than -1% (a dip inside a
//      still-intact tape, not a falling knife). A dip position is sold when the
//      close recovers back to the EMA, or after 300 bars at the latest. If a dip
//      name rotates into the momentum top three it is topped up to the core size
//      and from then on follows the rotation rules.
//
// Exits are deliberately unhurried: there is no per-position stop-loss or trailing
// stop, because on 1-minute pool prices those mostly sell noise and buy it back
// higher. Risk is bounded instead by the positive-return filter (losers leave at
// the next hourly rebalance), by position sizing, and by one hard brake: if equity
// ever falls 8% below its running peak, everything is sold and the bot stays in
// cash for the rest of the window.
//
// Order handling follows the replay's rules: sells decided on a bar fill at the
// next bar's open and their proceeds never fund buys in the same reply, so when a
// rebalance sells anything, its buys are sent on the following bar. Every order
// caps slippage at 200 bps from the latest close. The bot is fully deterministic:
// no clock, no randomness, no files, no network; the EMAs run in float64 on
// + - * / alone so the same bars always produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants -------------------------------------------------------
const LOOKBACK = 240; // bars of trailing return used to rank symbols (4 hours)
const REBALANCE_EVERY = 60; // bars between rotation checks (1 hour)
const HOLD_TOP = 3; // momentum names held at once
const CORE_BPS = 3000n; // core position target: 30% of equity
const DIP_BPS = 600n; // dip position size: 6% of equity
const DIP_EMA_SPAN = 60; // EMA a dip is measured against
const DIP_DEPTH = 0.005; // buy when close is 0.5% under that EMA
const DIP_FLOOR = -0.01; // ...but only while the 240-bar return is above -1%
const DIP_MAX_HOLD = 300; // bars after which a dip position is closed anyway
const BRAKE_DROP = 0.08; // equity 8% under its peak -> liquidate and halt
const SLIPPAGE_CAP = 200; // max_slippage_bps on every order
const BPS_DEN = 10000n;

// --- per-symbol bookkeeping ---------------------------------------------------
interface Track {
  closes: (number | null)[]; // latest close (float) as of each batch seq
  emaWarm: number[]; // closes collected while the dip EMA seeds
  ema: number | null; // dip EMA value once seeded
  kind: 'core' | 'dip' | null; // why the current position was opened
  heldSince: number; // seq where the current position was first seen held
}

const tracks = new Map<string, Track>();
let nextRebalance = LOOKBACK;
let queuedBuys: string[] | null = null; // core buys deferred one bar after sells
let peakEquity = 0; // running peak of equity, in quote units as float
let halted = false; // the 8% brake has fired

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], emaWarm: [], ema: null, kind: null, heldSince: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

/** Advance one symbol's dip EMA by one fresh close. */
function stepEma(t: Track, close: number): void {
  if (t.ema !== null) {
    t.ema += (2 / (DIP_EMA_SPAN + 1)) * (close - t.ema);
    return;
  }
  t.emaWarm.push(close);
  if (t.emaWarm.length === DIP_EMA_SPAN) {
    let sum = 0;
    for (const x of t.emaWarm) sum += x;
    t.ema = sum / DIP_EMA_SPAN;
    t.emaWarm = [];
  }
}

/** Trailing LOOKBACK-bar return ending at seq, or null without both closes. */
function trailingReturn(t: Track, seq: number): number | null {
  if (seq < LOOKBACK) return null;
  const now = t.closes[seq];
  const then = t.closes[seq - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined || then === 0) return null;
  return now / then - 1;
}

/** Symbols ranked best-first by trailing return; unrankable ones go last. */
function ranked(state: BarsState, seq: number): { symbol: string; ret: number | null }[] {
  const rows = state.hello.symbols.map(({ symbol }) => ({ symbol, ret: trailingReturn(trackOf(symbol), seq) }));
  rows.sort((a, b) => {
    if (a.ret === null && b.ret === null) return 0;
    if (a.ret === null) return 1;
    if (b.ret === null) return -1;
    return b.ret - a.ret;
  });
  return rows;
}

/** A buy sized to bring the symbol to `targetBps` of equity, or null if pointless. */
function buyToTarget(state: BarsState, symbol: string, targetBps: bigint, cashLeft: bigint): { order: OrderInput; spend: bigint } | null {
  const held = state.positions.get(symbol);
  const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
  const target = (state.equity * targetBps) / BPS_DEN;
  let spend = target - heldValue;
  if (spend <= 0n) return null;
  const room = state.weightRoom(symbol);
  if (spend > room) spend = room;
  if (spend > cashLeft) spend = cashLeft;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { order: { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_CAP }, spend };
}

await runBars({
  onHello(state) {
    peakEquity = Number(state.equity);
    nextRebalance = Math.max(LOOKBACK, state.warmupBars);
  },

  onBatch(state, batch) {
    const seq = batch.seq;

    // Fold this batch into the indicators: fresh bars step the EMAs, and every
    // symbol records its latest close for the trailing-return ranking.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      stepEma(trackOf(bar.symbol), Number(bar.c));
    }
    for (const { symbol } of state.hello.symbols) {
      const t = trackOf(symbol);
      const c = state.close(symbol);
      t.closes[seq] = c === null ? null : Number(c);
      // Keep the position bookkeeping honest against what the account shows:
      // a flat symbol has no kind, and heldSince marks when a position appeared.
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) {
        t.kind = null;
        t.heldSince = -1;
      } else if (t.heldSince < 0) {
        t.heldSince = seq;
      }
    }

    const equityNow = Number(state.equity);
    if (equityNow > peakEquity) peakEquity = equityNow;
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Hard brake: 8% under the equity peak means the tape has turned hostile;
    // sell everything and never buy again this window.
    if (!halted && peakEquity > 0 && equityNow <= peakEquity * (1 - BRAKE_DROP)) {
      halted = true;
    }
    if (halted) {
      for (const [symbol, p] of state.positions) {
        if (orders.length >= maxOrders) break;
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE_CAP });
      }
      return orders;
    }

    // Dip exits: the bounce back to the EMA, or the 300-bar time limit.
    for (const { symbol } of state.hello.symbols) {
      const t = trackOf(symbol);
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n || t.kind !== 'dip' || !fresh.has(symbol)) continue;
      const close = t.closes[seq];
      if (close === null || close === undefined) continue;
      const bounced = t.ema !== null && close >= t.ema;
      const stale = t.heldSince >= 0 && seq - t.heldSince >= DIP_MAX_HOLD;
      if (bounced || stale) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_CAP });
      }
    }
    if (orders.length > 0) return orders;

    // Core buys deferred from a rebalance that sold first (proceeds land now).
    if (queuedBuys !== null) {
      let cashLeft = state.cash;
      for (const symbol of queuedBuys) {
        if (orders.length >= maxOrders) break;
        const sized = buyToTarget(state, symbol, CORE_BPS, cashLeft);
        if (sized !== null) {
          orders.push(sized.order);
          cashLeft -= sized.spend;
          trackOf(symbol).kind = 'core';
        }
      }
      queuedBuys = null;
      return orders;
    }

    // Hourly rotation check.
    if (seq >= nextRebalance) {
      nextRebalance = seq + REBALANCE_EVERY;
      const rows = ranked(state, seq);
      const want = new Set<string>();
      for (const row of rows) {
        if (want.size >= HOLD_TOP) break;
        if (row.ret !== null && row.ret > 0) want.add(row.symbol);
      }
      // Core names that rotated out are sold in full. Dip names are left to
      // their own exit rule; they are small and short-lived by design.
      for (const { symbol } of state.hello.symbols) {
        const t = trackOf(symbol);
        const held = state.positions.get(symbol);
        if (held !== undefined && held.qty > 0n && t.kind === 'core' && !want.has(symbol)) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_CAP });
        }
      }
      const incoming = [...want].filter((symbol) => {
        const held = state.positions.get(symbol);
        const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
        return heldValue * BPS_DEN < state.equity * CORE_BPS * 4n / 5n; // below 80% of target
      });
      if (orders.length > 0) {
        queuedBuys = incoming;
        return orders;
      }
      let cashLeft = state.cash;
      for (const symbol of incoming) {
        if (orders.length >= maxOrders) break;
        const sized = buyToTarget(state, symbol, CORE_BPS, cashLeft);
        if (sized !== null) {
          orders.push(sized.order);
          cashLeft -= sized.spend;
          trackOf(symbol).kind = 'core';
        }
      }
      if (orders.length > 0) return orders;
    }

    // Dip entries on symbols we are flat on, once enough history exists.
    if (seq >= LOOKBACK) {
      let cashLeft = state.cash;
      for (const { symbol } of state.hello.symbols) {
        if (orders.length >= maxOrders) break;
        const t = trackOf(symbol);
        const held = state.positions.get(symbol);
        if (held !== undefined && held.qty > 0n) continue;
        if (!fresh.has(symbol) || t.ema === null) continue;
        const close = t.closes[seq];
        if (close === null || close === undefined) continue;
        const ret = trailingReturn(t, seq);
        if (ret === null || ret <= DIP_FLOOR) continue;
        if (close >= t.ema * (1 - DIP_DEPTH)) continue;
        const sized = buyToTarget(state, symbol, DIP_BPS, cashLeft);
        if (sized !== null) {
          orders.push(sized.order);
          cashLeft -= sized.spend;
          t.kind = 'dip';
        }
      }
    }

    return orders;
  },
});
