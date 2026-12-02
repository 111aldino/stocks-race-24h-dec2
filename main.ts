// SlowTide v2 — patient multi-hour rotation over NVDAX / QQQX / SPYX / TSLAX.
//
// Economics of this replay drive everything: one round trip costs roughly
// 30-45 bps (10 bps fee per side + 5 bps modelled slippage per side + pool
// impact), while a typical 1-minute bar moves only a few bps. Any strategy
// that trades minute-scale noise pays the toll faster than it can earn.
// This bot therefore thinks in hours: it ranks the four names by their
// trailing 4-hour return, holds only names still trending up on that
// horizon, and otherwise sits in cash. A second, smaller sleeve buys
// shallow dips under a short EMA inside an intact trend and exits on the
// bounce. There is deliberately no tight per-position stop — on 1-minute
// pool prices tight stops mostly sell noise and repurchase it higher; risk
// is controlled by the hourly positive-trend filter, position sizing, an
// impact guard that refuses expensive entries, and one portfolio-level
// brake that liquidates everything if equity slips 7% below its peak.
//
// Replay mechanics respected here: orders decided on bar k fill at bar
// k+1's open, and sell proceeds never fund buys in the same reply — so a
// rebalance that sells sends its buys one bar later. All arithmetic is
// deterministic float64 (+ - * / only): no clock, no randomness, no
// network, no files. The same bars always yield the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const TREND_BARS = 240; // 4 hours of 1-minute bars: the ranking horizon
const CHECK_EVERY = 60; // rotation is reconsidered once per hour
const MAX_CORE = 3; // at most three trend names held at once
const CORE_WEIGHT_BPS = 2800n; // 28% of equity per trend name
const DIP_WEIGHT_BPS = 600n; // 6% of equity per dip name
const DIP_EMA_SPAN = 50; // EMA a dip is measured against
const DIP_DEPTH = 0.005; // buy a dip 0.5% under that EMA
const DIP_TREND_FLOOR = -0.01; // only while the 4h return is above -1%
const DIP_TIME_STOP = 300; // bars before an unbounced dip is closed anyway
const MAX_IMPACT_BPS = 30n; // refuse buys whose modelled impact exceeds this
const BRAKE = 0.07; // equity 7% under its peak -> liquidate and halt
const SLIP_CAP = 200; // max_slippage_bps on every order
const TEN_K = 10000n;
const HISTORY_CAP = 400; // closes kept per symbol (plenty past TREND_BARS)

// ---- state ----------------------------------------------------------------
interface Series {
  closes: number[]; // ring of recent closes, oldest first
  ema: number | null; // dip EMA, null until seeded
  seedSum: number; // running sum while seeding the EMA
  seedCount: number;
  role: 'core' | 'dip' | null; // why the live position exists
  openedAt: number; // seq when the live position first appeared, -1 if flat
}

const book = new Map<string, Series>();
let nextCheck = TREND_BARS;
let pendingBuys: string[] | null = null; // core buys deferred past a sell bar
let equityPeak = 0;
let stopped = false;

function seriesFor(symbol: string): Series {
  let s = book.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: null, seedSum: 0, seedCount: 0, role: null, openedAt: -1 };
    book.set(symbol, s);
  }
  return s;
}

/** Feed one fresh close into the dip EMA (seeded by a simple average). */
function feedEma(s: Series, close: number): void {
  if (s.ema !== null) {
    s.ema += (2 / (DIP_EMA_SPAN + 1)) * (close - s.ema);
    return;
  }
  s.seedSum += close;
  s.seedCount += 1;
  if (s.seedCount === DIP_EMA_SPAN) {
    s.ema = s.seedSum / DIP_EMA_SPAN;
    s.seedSum = 0;
    s.seedCount = 0;
  }
}

/** Trailing TREND_BARS return from the close ring, or null if too short. */
function trendReturn(s: Series): number | null {
  const n = s.closes.length;
  if (n <= TREND_BARS) return null;
  const then = s.closes[n - 1 - TREND_BARS];
  const now = s.closes[n - 1];
  if (then === undefined || now === undefined || then === 0) return null;
  return now / then - 1;
}

/** Order that lifts a symbol toward a target weight, or null if not worth it. */
function buyToward(
  state: BarsState,
  symbol: string,
  targetBps: bigint,
  cashLeft: bigint,
): { order: OrderInput; spend: bigint } | null {
  const held = state.positions.get(symbol);
  const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
  const target = (state.equity * targetBps) / TEN_K;
  let spend = target - heldValue;
  if (spend <= 0n) return null;
  const room = state.weightRoom(symbol);
  if (spend > room) spend = room;
  if (spend > cashLeft) spend = cashLeft;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  const impact = state.impactBps(symbol, spend);
  if (impact !== null && impact > MAX_IMPACT_BPS) return null;
  return {
    order: { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_CAP },
    spend,
  };
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_CAP };
}

await runBars({
  onHello(state) {
    equityPeak = Number(state.equity);
    nextCheck = Math.max(TREND_BARS, state.warmupBars);
  },

  onBatch(state, batch) {
    const seq = batch.seq;

    // Ingest bars: fresh closes advance EMAs and the close rings.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      const s = seriesFor(bar.symbol);
      const close = Number(bar.c);
      feedEma(s, close);
      s.closes.push(close);
      if (s.closes.length > HISTORY_CAP) s.closes.shift();
    }
    // Reconcile position bookkeeping with the account view.
    for (const { symbol } of state.hello.symbols) {
      const s = seriesFor(symbol);
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) {
        s.role = null;
        s.openedAt = -1;
      } else if (s.openedAt < 0) {
        s.openedAt = seq;
      }
    }

    const equityNow = Number(state.equity);
    if (equityNow > equityPeak) equityPeak = equityNow;
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_bar;

    // Portfolio brake: a 7% slide from the peak ends the day in cash.
    if (!stopped && equityPeak > 0 && equityNow <= equityPeak * (1 - BRAKE)) {
      stopped = true;
    }
    if (stopped) {
      for (const { symbol } of state.hello.symbols) {
        if (orders.length >= cap) break;
        const o = sellAll(state, symbol);
        if (o !== null) orders.push(o);
      }
      return orders;
    }

    // Dip exits first: bounced back to the EMA, or out of time.
    for (const { symbol } of state.hello.symbols) {
      const s = seriesFor(symbol);
      if (s.role !== 'dip' || !fresh.has(symbol)) continue;
      const close = s.closes[s.closes.length - 1];
      if (close === undefined) continue;
      const bounced = s.ema !== null && close >= s.ema;
      const expired = s.openedAt >= 0 && seq - s.openedAt >= DIP_TIME_STOP;
      if (bounced || expired) {
        const o = sellAll(state, symbol);
        if (o !== null) orders.push(o);
      }
    }
    if (orders.length > 0) return orders;

    // Core buys deferred from a sell-first rebalance (proceeds have landed).
    if (pendingBuys !== null) {
      let cashLeft = state.cash;
      for (const symbol of pendingBuys) {
        if (orders.length >= cap) break;
        const sized = buyToward(state, symbol, CORE_WEIGHT_BPS, cashLeft);
        if (sized !== null) {
          orders.push(sized.order);
          cashLeft -= sized.spend;
          seriesFor(symbol).role = 'core';
        }
      }
      pendingBuys = null;
      return orders;
    }

    // Hourly trend rotation.
    if (seq >= nextCheck) {
      nextCheck = seq + CHECK_EVERY;
      const scored = state.hello.symbols
        .map(({ symbol }) => ({ symbol, ret: trendReturn(seriesFor(symbol)) }))
        .sort((a, b) => {
          if (a.ret === null && b.ret === null) return 0;
          if (a.ret === null) return 1;
          if (b.ret === null) return -1;
          return b.ret - a.ret;
        });
      const wanted = new Set<string>();
      for (const row of scored) {
        if (wanted.size >= MAX_CORE) break;
        if (row.ret !== null && row.ret > 0) wanted.add(row.symbol);
      }
      for (const { symbol } of state.hello.symbols) {
        const s = seriesFor(symbol);
        if (s.role === 'core' && !wanted.has(symbol)) {
          const o = sellAll(state, symbol);
          if (o !== null) orders.push(o);
        }
      }
      const incoming = [...wanted].filter((symbol) => {
        const held = state.positions.get(symbol);
        const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
        return heldValue * TEN_K < (state.equity * CORE_WEIGHT_BPS * 4n) / 5n;
      });
      if (orders.length > 0) {
        pendingBuys = incoming;
        return orders;
      }
      let cashLeft = state.cash;
      for (const symbol of incoming) {
        if (orders.length >= cap) break;
        const sized = buyToward(state, symbol, CORE_WEIGHT_BPS, cashLeft);
        if (sized !== null) {
          orders.push(sized.order);
          cashLeft -= sized.spend;
          seriesFor(symbol).role = 'core';
        }
      }
      if (orders.length > 0) return orders;
    }

    // Dip entries: flat names only, dip inside a still-intact 4h trend.
    let cashLeft = state.cash;
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= cap) break;
      const s = seriesFor(symbol);
      const held = state.positions.get(symbol);
      if (held !== undefined && held.qty > 0n) continue;
      if (!fresh.has(symbol) || s.ema === null) continue;
      const close = s.closes[s.closes.length - 1];
      if (close === undefined) continue;
      const ret = trendReturn(s);
      if (ret === null || ret <= DIP_TREND_FLOOR) continue;
      if (close >= s.ema * (1 - DIP_DEPTH)) continue;
      const sized = buyToward(state, symbol, DIP_WEIGHT_BPS, cashLeft);
      if (sized !== null) {
        orders.push(sized.order);
        cashLeft -= sized.spend;
        s.role = 'dip';
      }
    }

    return orders;
  },
});
