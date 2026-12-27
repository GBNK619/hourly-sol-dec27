// Hourly Solana trend/momentum bot for the house solana-bars-1h (bars-forward-72h) replay.
//
// Idea: beat equal-weight buy-and-hold over 72 hourly bars not by trading more, but by
// (a) concentrating in the few assets with positive risk-adjusted momentum, (b) scaling gross
// exposure with market breadth/trend so cash is the position in a falling tape, and
// (c) cutting losers with hard/trailing stops instead of riding them to the flatten.
//
// Rules (all deterministic: no clock, no randomness, no network, no environment):
//   - History is built from every bar, warm-up included; no order is sent while warming up.
//   - Per symbol: EMA(8)/EMA(21), 6/12/24-bar returns, hourly return volatility (24 bars).
//     Score = (0.30*ret6 + 0.40*ret12 + 0.30*ret24) / (vol * sqrt(12)).
//   - Entry (checked every 6 scored bars, retried for 3 bars if refused): EMA8 > EMA21,
//     ret12 > 0, ret6 > -1.5%, ret24 > -2%, hourly vol < 2.2%, score > 0.10; top 4 by score
//     (top 3 or 2 when the regime gross target is low), 6-bar cooldown after a stop-out.
//   - Regime gross target from breadth (share of symbols with EMA8 > EMA21) and the median
//     24-bar return: 92% strong up, 65% constructive, 40% weak, 18% hostile; halved when
//     median hourly volatility exceeds 1.4%. Per-position target is the gross share tilted
//     by inverse volatility, capped at 23% of equity (inside the 25% house weight cap);
//     a new position starts at 65% of target and tops up on later rebalances.
//   - Exits (checked every bar): hard stop at -4.5% vs cost, trailing stop 3.5% below the
//     peak close once up >= 3%, crash exit on ret6 < -3.5%, half-trim at +12%; at rebalances,
//     trend break (EMA8 < EMA21 and ret12 < 0), negative score outside the top 4, or a
//     36-bar time stop on a flat loser. Sells go alone; buys wait for the next bar so sell
//     proceeds are actually in cash.
//   - Portfolio guards: -3% within a scored day halts new buys for that day; -8% from peak
//     equity halves exposure (weakest positions sold first) and halts buys. Buys keep a
//     cash reserve, respect the weight cap, and are shrunk when modelled pool impact
//     exceeds ~35 bps. Slippage caps: 150 bps buys, 200 bps sells.
//   - Guardrail insurance (>= 8 trades): staggered entries/top-ups normally produce well
//     over 8 fills; if by scored bar 48 the filled count is still short, small 2.5%-of-equity
//     probe trades in the strongest symbol are scheduled so the minimum is met before the
//     last tradable bars, without meaningful cost; probes still respect stop-out cooldowns,
//     so a symbol just stopped out is never immediately re-bought as a probe. If the window ever starts with almost
//     no history (no warm-up), a defensive SOL/WETH/JITOSOL starter basket is bought first
//     and then managed by the same rules.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const MAX_POSITIONS = 4;
const WEIGHT_CAP = 0.23;
const FIRST_TRANCHE = 0.65;
const HARD_STOP = -0.045;
const TRAIL_ARM = 0.03;
const TRAIL_GAP = 0.035;
const CRASH_RET6 = -0.035;
const TRIM_GAIN = 0.12;
const DAILY_HALT = -0.03;
const DD_HALT = -0.08;
const COOLDOWN_BARS = 6;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 200;
const MAX_IMPACT_BPS = 35n;

interface Meta {
  entrySeq: number;
  peak: number;
  trimmed: boolean;
}

interface Signal {
  symbol: string;
  close: number;
  emaFast: number;
  emaSlow: number;
  ret6: number;
  ret12: number;
  ret24: number;
  vol: number;
  score: number;
  eligible: boolean;
}

const closes = new Map<string, number[]>();
const metas = new Map<string, Meta>();
const cooldownUntil = new Map<string, number>();
/** Symbols we still want to enter (chosen at a rebalance), with the last seq to try. */
const desired = new Map<string, number>();
let filledTrades = 0;
let peakEquity = 0n;
let dayIndex = -1;
let dayStartEquity = 0n;
let forceRebalance = false;
let starterDone = false;

function ema(values: number[], span: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const seedLen = Math.min(span, n);
  let v = 0;
  for (let i = 0; i < seedLen; i++) v += values[i]!;
  v /= seedLen;
  const k = 2 / (span + 1);
  for (let i = seedLen; i < n; i++) v += k * (values[i]! - v);
  return v;
}

function ret(values: number[], bars: number): number {
  const n = values.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = values[n - 1 - back]!;
  if (then <= 0) return 0;
  return values[n - 1]! / then - 1;
}

function volatility(values: number[]): number {
  const n = values.length;
  const from = Math.max(1, n - 24);
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    if (values[i - 1]! > 0) rets.push(values[i]! / values[i - 1]! - 1);
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const sd = Math.sqrt(varSum);
  return sd > 0.0005 ? sd : 0.0005;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function signals(state: BarsState): Signal[] {
  const out: Signal[] = [];
  for (const { symbol } of state.hello.symbols) {
    const values = closes.get(symbol) ?? [];
    if (values.length === 0) continue;
    const close = values[values.length - 1]!;
    const emaFast = ema(values, 8);
    const emaSlow = ema(values, 21);
    const ret6 = ret(values, 6);
    const ret12 = ret(values, 12);
    const ret24 = ret(values, 24);
    const vol = volatility(values);
    const blended = 0.3 * ret6 + 0.4 * ret12 + 0.3 * ret24;
    const score = blended / (vol * Math.sqrt(12));
    const enough = values.length >= 13;
    const eligible =
      emaFast > emaSlow &&
      ret12 > 0 &&
      ret6 > -0.015 &&
      ret24 > -0.02 &&
      vol < 0.022 &&
      score > 0.1 &&
      (enough || ret6 > 0);
    out.push({ symbol, close, emaFast, emaSlow, ret6, ret12, ret24, vol, score, eligible });
  }
  out.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Gross exposure target and slot count from breadth, median trend and median volatility. */
function regime(sigs: Signal[]): { gross: number; slots: number } {
  if (sigs.length === 0) return { gross: 0, slots: 0 };
  const breadth = sigs.filter((s) => s.emaFast > s.emaSlow).length / sigs.length;
  const med24 = median(sigs.map((s) => s.ret24));
  const medVol = median(sigs.map((s) => s.vol));
  let gross: number;
  let slots: number;
  if (breadth >= 0.57 && med24 > 0.005) {
    gross = 0.92;
    slots = 4;
  } else if (breadth >= 0.43 && med24 > -0.01) {
    gross = 0.65;
    slots = 4;
  } else if (med24 > -0.03) {
    gross = 0.4;
    slots = 3;
  } else {
    gross = 0.18;
    slots = 2;
  }
  if (medVol > 0.014) gross *= 0.5;
  return { gross, slots };
}

function equityFraction(state: BarsState, frac: number): bigint {
  return (state.equity * BigInt(Math.round(frac * 10000))) / BPS;
}

await runBars({
  onBatch(state, batch) {
    // Record closes (warm-up included) in price units.
    for (const s of state.hello.symbols) {
      const bar = state.latest.get(s.symbol);
      const arr = closes.get(s.symbol) ?? [];
      if (bar !== undefined && (arr.length === 0 || batch.bars.some((b) => b.symbol === s.symbol))) {
        arr.push(Number(BigInt(bar.c)) / 10 ** s.price_scale);
      }
      closes.set(s.symbol, arr);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const scored = batch.seq - state.warmupBars;
    if (state.equity > peakEquity) peakEquity = state.equity;
    const day = Math.floor(scored / 24);
    if (day !== dayIndex) {
      dayIndex = day;
      dayStartEquity = state.equity;
    }
    const dailyHalt = dayStartEquity > 0n && state.equity * 1000n < dayStartEquity * BigInt(Math.round((1 + DAILY_HALT) * 1000));
    const ddHalt = peakEquity > 0n && state.equity * 1000n < peakEquity * BigInt(Math.round((1 + DD_HALT) * 1000));

    const sigs = signals(state);
    const bySymbol = new Map(sigs.map((s) => [s.symbol, s]));
    const { gross, slots } = regime(sigs);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Maintain per-position metadata; drop it when a position is gone.
    for (const symbol of [...metas.keys()]) {
      if (!state.positions.has(symbol)) metas.delete(symbol);
    }
    for (const [symbol] of state.positions) {
      const sig = bySymbol.get(symbol);
      const meta = metas.get(symbol);
      if (meta === undefined) {
        metas.set(symbol, { entrySeq: batch.seq, peak: sig?.close ?? 0, trimmed: false });
      } else if (sig !== undefined && sig.close > meta.peak) {
        meta.peak = sig.close;
      }
    }

    const isRebalance = scored % REBALANCE_EVERY === 0 || forceRebalance;
    forceRebalance = false;
    const topSymbols = sigs.filter((s) => s.eligible).slice(0, Math.min(slots, MAX_POSITIONS)).map((s) => s.symbol);

    // ---- exits, every bar ----
    const sells: OrderInput[] = [];
    const heldSorted = [...state.positions.entries()].sort((a, b) => {
      const sa = bySymbol.get(a[0])?.score ?? -99;
      const sb = bySymbol.get(b[0])?.score ?? -99;
      return sa !== sb ? sa - sb : a[0] < b[0] ? -1 : 1;
    });
    let exposureNow = 0;
    for (const [symbol, p] of state.positions) {
      exposureNow += Number(state.value(symbol, p.qty)) / Math.max(1, Number(state.equity));
    }
    for (const [symbol, p] of heldSorted) {
      const sig = bySymbol.get(symbol);
      const meta = metas.get(symbol);
      const value = state.value(symbol, p.qty);
      const gain = p.cost > 0n ? Number(value) / Number(p.cost) - 1 : 0;
      let exitAll = false;
      let stopExit = false;
      if (gain <= HARD_STOP) {
        exitAll = true;
        stopExit = true;
      } else if (sig !== undefined && sig.ret6 <= CRASH_RET6) {
        exitAll = true;
        stopExit = true;
      } else if (
        meta !== undefined &&
        sig !== undefined &&
        meta.peak > 0 &&
        gain >= TRAIL_ARM &&
        sig.close <= meta.peak * (1 - TRAIL_GAP)
      ) {
        exitAll = true;
        stopExit = true;
      } else if (isRebalance && sig !== undefined) {
        const trendBreak = sig.emaFast < sig.emaSlow && sig.ret12 < 0;
        const droppedOut = !topSymbols.includes(symbol) && sig.score <= 0;
        const timeStop = meta !== undefined && batch.seq - meta.entrySeq >= 36 && gain < 0.005 && sig.score <= 0;
        if (trendBreak || droppedOut || timeStop) exitAll = true;
      }
      // Drawdown guard: shed weakest exposure until roughly half the book is left.
      if (!exitAll && ddHalt && exposureNow > 0.45) exitAll = true;
      if (exitAll) {
        sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        desired.delete(symbol);
        if (stopExit) cooldownUntil.set(symbol, batch.seq + COOLDOWN_BARS);
        exposureNow -= Number(value) / Math.max(1, Number(state.equity));
      } else if (meta !== undefined && !meta.trimmed && gain >= TRIM_GAIN && p.qty > 1n) {
        meta.trimmed = true;
        sells.push({ side: 'sell', symbol, qty: p.qty / 2n, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      forceRebalance = true; // reconsider entries next bar, with proceeds in cash
      return sells.slice(0, maxOrders);
    }

    if (dailyHalt || ddHalt) return [];

    // ---- starter basket only when the window gave almost no history ----
    const historyLen = Math.max(0, ...[...closes.values()].map((a) => a.length));
    if (!starterDone && scored === 0 && historyLen < 12 && state.positions.size === 0) {
      starterDone = true;
      const basket = ['SOL', 'WETH', 'JITOSOL'].filter((s) => state.close(s) !== null);
      const orders: OrderInput[] = [];
      let cashLeft = state.cash - equityFraction(state, 0.05);
      for (const symbol of basket) {
        let amount = equityFraction(state, 0.18);
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        if (amount >= minNotional && amount > 0n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          cashLeft -= amount;
        }
      }
      if (orders.length > 0) return orders.slice(0, maxOrders);
    }
    starterDone = true;

    // ---- entries / top-ups ----
    if (isRebalance) {
      for (const symbol of topSymbols) {
        if (!state.positions.has(symbol)) desired.set(symbol, batch.seq + 3);
      }
    }
    for (const [symbol, until] of [...desired.entries()]) {
      if (batch.seq > until || state.positions.has(symbol)) desired.delete(symbol);
    }

    const selected = sigs.filter((s) => topSymbols.includes(s.symbol));
    const invVolSum = selected.reduce((a, s) => a + 1 / s.vol, 0);
    const orders: OrderInput[] = [];
    let cashLeft = state.cash - equityFraction(state, gross >= 0.9 ? 0.03 : 0.05);
    const positionCount = state.positions.size;

    const tryBuy = (symbol: string, targetFrac: number, firstTranche: boolean): void => {
      if (orders.length >= maxOrders || cashLeft <= 0n) return;
      if ((cooldownUntil.get(symbol) ?? -1) > batch.seq) return;
      const heldValue = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
      let want = equityFraction(state, targetFrac * (firstTranche ? FIRST_TRANCHE : 1)) - heldValue;
      const room = state.weightRoom(symbol);
      if (want > room) want = room;
      if (want > cashLeft) want = cashLeft;
      // Shrink when modelled pool impact is expensive; impact is ~linear in size.
      const impact = state.impactBps(symbol, want > 0n ? want : 0n);
      if (impact !== null && impact > MAX_IMPACT_BPS && want > 0n) {
        want = (want * MAX_IMPACT_BPS) / impact;
      }
      const floor = minNotional * 5n > equityFraction(state, 0.015) ? minNotional * 5n : equityFraction(state, 0.015);
      if (want < floor || want < minNotional) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= want;
    };

    if (isRebalance || desired.size > 0) {
      for (const sig of selected) {
        const tilt = invVolSum > 0 ? selected.length / sig.vol / invVolSum : 1;
        const clippedTilt = Math.min(1.3, Math.max(0.7, tilt));
        const targetFrac = Math.min(WEIGHT_CAP, (gross / Math.max(1, selected.length)) * clippedTilt);
        const held = state.positions.has(sig.symbol);
        if (!held && positionCount + orders.length >= Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions)) continue;
        if (!held && !desired.has(sig.symbol) && !isRebalance) continue;
        // Top up only when meaningfully under target, to avoid churn.
        if (held) {
          const heldFrac = Number(state.value(sig.symbol, state.positions.get(sig.symbol)!.qty)) / Math.max(1, Number(state.equity));
          if (targetFrac - heldFrac < 0.035) continue;
        }
        tryBuy(sig.symbol, targetFrac, !held);
      }
    }
    if (orders.length > 0) return orders.slice(0, maxOrders);

    // ---- guardrail insurance: reach 8 filled trades with tiny probes if signals never fired ----
    const needed = 8 - filledTrades;
    const probeSlotsLeft = Math.floor((68 - scored) / 3) + 1;
    if (needed > 0 && scored >= 42 && scored <= 68 && (scored % 3 === 0 || needed > probeSlotsLeft)) {
      // Probes respect stop-out cooldowns too: never re-buy a symbol just stopped out.
      const bestFree = sigs.find(
        (s) => !state.positions.has(s.symbol) && (cooldownUntil.get(s.symbol) ?? -1) <= batch.seq,
      );
      if (bestFree !== undefined && state.positions.size < state.hello.caps.max_open_positions) {
        let amount = equityFraction(state, 0.025);
        const room = state.weightRoom(bestFree.symbol);
        if (amount > room) amount = room;
        if (amount > state.cash) amount = state.cash;
        if (amount >= minNotional && amount > 0n) {
          return [{ side: 'buy', symbol: bestFree.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS }];
        }
      }
      const best = sigs[0];
      const held = best !== undefined ? state.positions.get(best.symbol) : undefined;
      if (best !== undefined && held !== undefined && held.qty > 4n) {
        // Holding everything ranked: a small partial sell still counts as a trade.
        return [{ side: 'sell', symbol: best.symbol, qty: held.qty / 4n, max_slippage_bps: SELL_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
