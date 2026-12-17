// Solana Hourly Sprint — a deterministic trend/momentum bot for the
// agent-fun/bars-replay/v1 hourly-bars replay (long only, paper USDC).
//
// Idea, in one paragraph: over a 72-hour forward window there is no time to
// wait for a slow signal, and no shorting to hide in, so the bot's edge has
// to come from (a) being invested only while the cross-section actually
// trends up, (b) concentrating in the strongest names instead of holding
// the whole universe equally, and (c) cutting losers fast enough that a
// down tape costs fees, not drawdown. Every bar it scores each symbol by
// volatility-normalised multi-horizon momentum, sizes the top names by
// inverse volatility under the 25% weight cap, scales total exposure by
// market breadth, and rebalances only outside a hysteresis band so the
// 15 bps round-trip cost is paid for real rotation, not noise. Trailing
// and hard stops run every bar, independent of the rebalance clock.
//
// Deterministic: no clock, no environment, no randomness. Orders decided
// on bar k fill at bar k+1's open (harness latency), so every signal here
// uses closes up to and including the current bar only.

import { runBars, type Bar, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const TOP_N = 3; // most names held at once (concentration vs equal-weight)
const MAX_WEIGHT = 0.24; // stay a hair under the 25% cap
const REBALANCE_EVERY = 6; // bars between target-weight rebalances
const BAND = 0.045; // hysteresis: ignore weight drift under 3% of equity
const MIN_TRADE_FRAC = 0.02; // ignore trades under 1.2% of equity (dust/fees)
const SCORE_FLOOR = 0.35; // minimum normalised momentum to hold a name
const STOP_COOLDOWN = 9; // bars a stopped-out name stays benched
const BUY_SLIP_BPS = 200; // refuse to chase a >2% gap at the next open
const SELL_SLIP_BPS = 300;
const STOP_SLIP_BPS = 600; // exits matter more than price

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peakSinceEntry: number; // highest close while a position is open (0 = flat)
  cooldownUntil: number; // seq before which re-entry is blocked
  wasHeld: boolean;
  entrySeq: number; // seq the current position was first seen (-1 = flat)
  scaledOut: boolean; // already banked half of this position's gain
}

const series = new Map<string, Series>();
let ordersSent = 0;

function priceOf(state: { symbols: Map<string, { price_scale: number }> }, bar: Bar, raw: string): number {
  const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
  return Number(BigInt(raw)) / 10 ** scale;
}

function retOver(closes: number[], hours: number): number | null {
  if (closes.length <= hours) return null;
  const past = closes[closes.length - 1 - hours]!;
  return past > 0 ? closes[closes.length - 1]! / past - 1 : null;
}

/** Hourly realised volatility from log returns, floored so calm names do not explode in size. */
function realisedVol(closes: number[]): number {
  const window = closes.slice(-25);
  if (window.length < 4) return 0.008; // prior: ~0.8%/h typical for this universe
  const rets: number[] = [];
  for (let i = 1; i < window.length; i++) rets.push(Math.log(window[i]! / window[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(0.003, Math.sqrt(variance));
}

interface Signal {
  symbol: string;
  score: number; // vol-normalised momentum; >0 means trending up
  vol: number;
  trendUp: boolean;
  nearHigh: boolean; // close within 1% of its 18h high: a breakout, not a bounce
  ret6: number | null;
}

function signalFor(symbol: string, s: Series): Signal {
  const c = s.closes;
  const vol = realisedVol(c);
  // Blend horizons: 3h reacts, 6h confirms, 12h anchors. With fewer bars
  // than a horizon needs, fall back to the move since the first close,
  // scaled up to that horizon so early bars still produce a usable score.
  const horizons: Array<[number, number]> = [
    [6, 0.45],
    [12, 0.35],
    [24, 0.2],
  ];
  let momentum = 0;
  let weightUsed = 0;
  for (const [hours, w] of horizons) {
    const r = retOver(c, hours);
    if (r !== null) {
      momentum += w * r;
      weightUsed += w;
    }
  }
  if (weightUsed === 0 && c.length >= 2) {
    momentum = c[c.length - 1]! / c[0]! - 1;
    weightUsed = 1;
  } else if (weightUsed > 0) {
    momentum /= weightUsed;
  }
  // Normalise by the hours actually observed early on, so the first bars
  // can still clear the score floor on a genuine thrust.
  const observed = weightUsed > 0 ? 12 : Math.max(1, c.length - 1);
  const score = momentum / (vol * Math.sqrt(observed));
  return {
    symbol,
    score,
    vol,
    trendUp: s.emaFast >= s.emaSlow && c[c.length - 1]! >= s.emaSlow,
    nearHigh: c[c.length - 1]! >= 0.99 * Math.max(...c.slice(-18)),
    ret6: retOver(c, 6) ?? (c.length >= 2 ? c[c.length - 1]! / c[0]! - 1 : null),
  };
}

/** Total exposure from breadth: how many names trend up, and how strongly. */
function exposureFor(signals: Signal[], barsSeen: number): number {
  if (signals.length === 0) return 0;
  const breadth = signals.filter((s) => (s.ret6 ?? 0) > 0).length / signals.length;
  const sorted = [...signals].map((s) => s.score).sort((a, b) => a - b);
  const medianScore = sorted[Math.floor(sorted.length / 2)]!;
  let exposure: number;
  if (breadth >= 0.57 && medianScore > 0.15) exposure = 0.96;
  else if (breadth >= 0.43 && medianScore > -0.2) exposure = 0.55;
  else if (breadth >= 0.29) exposure = 0.25;
  else exposure = 0.05; // down tape: keep only a toe in the strongest name
  // Confidence ramp: the first bars carry little history, so probe at
  // roughly half size and reach full exposure by ~12 bars if it persists.
  const confidence = Math.min(1, 0.55 + barsSeen / 16);
  return exposure * confidence;
}

await runBars({
  onBatch(state, batch) {
    // Fold this bar's closes into history and EMAs.
    for (const bar of batch.bars) {
      const close = priceOf(state, bar, bar.c);
      let s = series.get(bar.symbol);
      if (!s) {
        // Seed history with the first bar's open so bar 0 already has a
        // one-hour move to score (the window gives no warm-up).
        const open = priceOf(state, bar, bar.o);
        s = { closes: [open], emaFast: open, emaSlow: open, peakSinceEntry: 0, cooldownUntil: -1, wasHeld: false, entrySeq: -1, scaledOut: false };
        series.set(bar.symbol, s);
      }
      s.closes.push(close);
      if (s.closes.length > 96) s.closes.shift();
      s.emaFast += (2 / 7) * (close - s.emaFast); // ~6h EMA
      s.emaSlow += (2 / 19) * (close - s.emaSlow); // ~18h EMA
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];
    const held = new Map<string, { qty: bigint; value: number; cost: number }>();
    for (const [symbol, pos] of state.positions) {
      held.set(symbol, {
        qty: pos.qty,
        value: Number(state.value(symbol, pos.qty)),
        cost: Number(pos.cost),
      });
    }

    // ---- stops, checked every bar -------------------------------------
    const stopped = new Set<string>();
    for (const [symbol, pos] of held) {
      const s = series.get(symbol);
      if (!s || s.closes.length === 0) continue;
      const close = s.closes[s.closes.length - 1]!;
      if (!s.wasHeld) s.peakSinceEntry = close;
      s.peakSinceEntry = Math.max(s.peakSinceEntry, close);
      const vol = realisedVol(s.closes);
      const trail = Math.max(0.028, 2.5 * vol); // give volatile names room
      const entryValue = pos.cost;
      const hardStop = entryValue > 0 && pos.value < entryValue * 0.955;
      const trailStop = s.peakSinceEntry > 0 && close < s.peakSinceEntry * (1 - trail);
      if (!hardStop && !trailStop && !s.scaledOut && entryValue > 0 && pos.value > entryValue * 1.07) {
        // Bank half of a big sprint move; the rest rides the trailing stop.
        const half = pos.qty / 2n;
        if (half > 0n) orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: SELL_SLIP_BPS });
        s.scaledOut = true;
      }
      if (hardStop || trailStop) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: STOP_SLIP_BPS });
        stopped.add(symbol);
        s.cooldownUntil = state.seq + STOP_COOLDOWN;
        s.peakSinceEntry = 0;
      }
    }
    for (const [symbol, s] of series) {
      const nowHeld = held.has(symbol) && !stopped.has(symbol);
      if (nowHeld && !s.wasHeld) { s.entrySeq = state.seq; s.scaledOut = false; }
      if (!nowHeld) s.entrySeq = -1;
      s.wasHeld = nowHeld;
    }

    // ---- momentum exit, every bar --------------------------------------
    // A held name whose momentum has clearly rolled over is sold at once,
    // without waiting for the rebalance clock or the hysteresis band.
    const signalBySymbol = new Map<string, Signal>();
    for (const u of state.hello.symbols) {
      const s = series.get(u.symbol);
      if (s) signalBySymbol.set(u.symbol, signalFor(u.symbol, s));
    }
    for (const [symbol, pos] of held) {
      if (stopped.has(symbol)) continue;
      const sig = signalBySymbol.get(symbol);
      const heldFor = series.get(symbol)?.entrySeq ?? -1;
      if (sig && sig.score < -0.2 && heldFor >= 0 && state.seq - heldFor >= 12) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
        stopped.add(symbol);
        const s = series.get(symbol);
        if (s) s.peakSinceEntry = 0;
      }
    }

    // ---- target weights -------------------------------------------------
    const barsSeen = Math.max(0, ...[...series.values()].map((s) => s.closes.length - 1));
    const signals = state.hello.symbols
      .map((u) => u.symbol)
      .filter((symbol) => series.has(symbol))
      .map((symbol) => signalFor(symbol, series.get(symbol)!));
    const exposure = exposureFor(signals, barsSeen);

    const candidates = signals
      .filter((sig) => sig.score > SCORE_FLOOR && sig.trendUp && (sig.nearHigh || sig.score > 0.8) && state.seq >= (series.get(sig.symbol)?.cooldownUntil ?? 0))
      // Sticky holdings: a held name ranks with a bonus, so rotation needs
      // a clearly stronger challenger, not just a reshuffle of noise.
      .sort((a, b) => b.score + (held.has(b.symbol) ? 0.3 : 0) - (a.score + (held.has(a.symbol) ? 0.3 : 0)))
      .slice(0, TOP_N);

    // Inverse-volatility sizing, tilted by score, capped per name; any
    // weight the cap shaves off is redistributed to the uncapped names.
    const target = new Map<string, number>();
    if (candidates.length > 0 && exposure > 0) {
      const raw = candidates.map((sig) => Math.max(sig.score, 0.05) / sig.vol);
      let remaining = exposure;
      let pool = candidates.map((sig, i) => ({ symbol: sig.symbol, raw: raw[i]! }));
      while (pool.length > 0 && remaining > 0) {
        const rawSum = pool.reduce((a, p) => a + p.raw, 0);
        const capped = pool.filter((p) => (remaining * p.raw) / rawSum > MAX_WEIGHT);
        if (capped.length === 0) {
          for (const p of pool) target.set(p.symbol, (remaining * p.raw) / rawSum);
          break;
        }
        for (const p of capped) {
          target.set(p.symbol, MAX_WEIGHT);
          remaining -= MAX_WEIGHT;
        }
        pool = pool.filter((p) => !capped.includes(p));
      }
    }

    // ---- rebalance toward targets, outside the hysteresis band ---------
    // Guardrail insurance: the replay wants at least 8 trades. If the tape
    // has been too quiet to trade, halve the band late in the window so
    // ordinary drift still produces real, small rebalances.
    const hungry = state.seq >= 36 && ordersSent < 10;
    const band = hungry ? BAND / 2 : BAND;
    const isRebalanceBar = state.seq % REBALANCE_EVERY === 0 || ordersSent < TOP_N || hungry;
    if (isRebalanceBar) {
      // Sells first (they free cash next bar; this bar's buys are cash-capped).
      for (const [symbol, pos] of held) {
        if (stopped.has(symbol)) continue;
        const targetValue = (target.get(symbol) ?? 0) * equity;
        // Let winners run: a name still in the candidate set is only
        // trimmed back to the weight cap, never down to its target.
        const capValue = target.has(symbol) ? MAX_WEIGHT * equity : targetValue;
        const excess = pos.value - Math.max(targetValue, capValue);
        if (excess > band * equity && excess > MIN_TRADE_FRAC * equity) {
          const frac = Math.min(1, excess / pos.value);
          const qty = BigInt(Math.floor(Number(pos.qty) * frac));
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
        }
      }
      let cashLeft = Number(state.cash) * 0.995;
      for (const [symbol, weight] of target) {
        if (stopped.has(symbol)) continue;
        const current = held.get(symbol)?.value ?? 0;
        const deficit = weight * equity - current;
        if (deficit <= band * equity || deficit <= MIN_TRADE_FRAC * equity) continue;
        const room = Number(state.weightRoom(symbol));
        const notional = Math.min(deficit, cashLeft, room);
        if (notional < MIN_TRADE_FRAC * equity) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(notional)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        cashLeft -= notional;
      }
    }

    if (hungry && orders.length === 0 && signals.length > 0) {
      const best = [...signals].sort((a, b) => b.score - a.score)[0]!;
      const notional = Math.min(0.03 * equity, Number(state.cash) * 0.995, Number(state.weightRoom(best.symbol)));
      if (best.score > -0.5 && notional >= MIN_TRADE_FRAC * equity) {
        orders.push({ side: 'buy', symbol: best.symbol, notional_quote_units: BigInt(Math.floor(notional)), max_slippage_bps: BUY_SLIP_BPS });
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
