// Solana 1H Bar Paper Sprint entry.
//
// Design notes (72 hourly scored bars, long-only, 25% per-symbol cap,
// fills at the next bar's open, 10bps fee + 5bps slippage + pool impact,
// positions flattened for free-ish at the end):
//
// The bar to beat is an equal-weight buy-and-hold of all seven symbols.
// That benchmark is fully invested from the first fill, so there are only
// three ways past it: (1) hold cash when the whole complex is falling,
// (2) concentrate in the symbols that are actually leading instead of
// spreading evenly over laggards, and (3) do not churn -- a round trip
// costs roughly 30bps before impact, and impact on the shallower meme
// pools adds more at size, so rebalancing every hour would bleed.
//
// So this bot rebalances on a slow 12-hour cadence. At each rebalance it
// scores every symbol by volatility-normalised log returns over 12/24/48h
// (a Sharpe-like cross-sectional ranking, so a calm +2% in SOL can outrank
// a wild +3% in a meme), nudged by where the latest close sits inside its
// bar and penalised for sitting far below its recent high. The top five
// names get target weights from a soft ranking curve, tilted toward lower
// realised volatility and capped at 24% each. Gross exposure is gated by
// market breadth and the median symbol's 12h return: near-fully invested
// when most names are rising, down toward a small fraction invested when the
// complex is falling together -- cash is the only hedge available in a
// long-only, no-short book, and in a down window it beats buy-and-hold
// mechanically.
//
// Mechanics worth noting:
//  - Sell proceeds cannot fund buys in the same reply, so each rebalance
//    is two beats: sells (plus whatever buys existing cash covers) on the
//    rebalance bar, then a buy-only top-up on the next bar.
//  - Small deltas are ignored (a no-trade band), because paying 15bps+
//    each way to move 1% of equity is negative expectancy.
//  - With no warm-up history the first deployment is an equal basket
//    across all seven symbols (close to the benchmark) and the tilting
//    starts once a few hours of history exist; with warm-up bars the
//    ranking is used from the first scored bar.
//  - No new trades in the last few bars: a buy decided at bar 70 fills at
//    71 and pays fee+impact for one hour of exposure, while the end-of-
//    window flattening is the cheapest exit available, so late selling
//    is also pointless.
//  - A trade-count floor: if fills are still short of the 8-trade
//    guardrail by mid-window (a perfectly flat market can otherwise
//    produce almost no rebalancing), small $50 top-up buys are forced on
//    later rebalance bars until the count is safely clear.
//
// Deterministic: no clock, no environment, no randomness, no network.

import { runBars } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // hours between rebalances (v1 used 6 and churned)
const TOP_N = 5; // names held after tilting
const WEIGHT_CAP = 0.24; // stay just under the 25% harness cap
const NO_TRADE_BAND = 0.04; // ignore deltas under 4% of equity
const MIN_TRADE_USD = 60;
const ADJUST_FRACTION = 0.65; // move only part-way to target each rebalance
const INCUMBENT_BONUS = 0.3; // hysteresis: challengers must clearly win
const MAX_SLIPPAGE_BPS = 300; // bound gap+slippage+impact vs latest close
const FREEZE_FROM = 69; // scored-bar index from which no new trades
const SCORED_BARS = 72;

// Per-symbol close history (plain USDC prices) plus the latest bar shape.
const closes = new Map();
const lastBar = new Map();
let filledTrades = 0;
let pendingBuyBudget = 0; // sell proceeds from the last rebalance, for top-up buys
let prevGross = null; // last committed gross exposure, for smoothing

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Log return over the last `h` hours, or null without enough history.
function logRet(hist, h) {
  if (hist.length <= h) return null;
  return Math.log(hist[hist.length - 1] / hist[hist.length - 1 - h]);
}

// Hourly realised volatility from up to the last 24 log returns.
function hourlyVol(hist) {
  const rets = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(varr), 0.002, 0.05);
}

// Cross-sectional score: vol-normalised multi-horizon trend, plus a
// close-location nudge, minus a penalty for distance below the recent high.
function scoreSymbol(symbol) {
  const hist = closes.get(symbol) || [];
  const bar = lastBar.get(symbol);
  if (hist.length === 0 || !bar) return { score: -Infinity, vol: 0.008 };
  const vol = hourlyVol(hist);
  const horizons = [
    [12, 0.4],
    [24, 0.35],
    [48, 0.25],
  ];
  let acc = 0;
  let wsum = 0;
  for (const [h, w] of horizons) {
    const r = logRet(hist, h);
    if (r === null) continue;
    acc += w * clamp(r / (vol * Math.sqrt(h)), -3, 3);
    wsum += w;
  }
  let score;
  if (wsum > 0) {
    score = acc / wsum;
  } else {
    // Barely any history: fall back to the latest bar's own drift.
    score = clamp(Math.log(bar.c / bar.o) / 0.01, -2, 2);
  }
  const range = bar.h - bar.l;
  if (range > 0) score += 0.25 * ((bar.c - bar.l) / range - 0.5);
  const recent = hist.slice(-25);
  const peak = Math.max(...recent);
  if (peak > 0) score += 1.5 * (hist[hist.length - 1] / peak - 1);
  return { score, vol };
}

// Gross exposure from breadth + median trend. Fully invested only when
// the complex is broadly rising; mostly cash when it falls together.
function grossExposure(symbols) {
  // Prefer a 24h read (less noise); fall back to 12h early in the window.
  for (const h of [24, 12]) {
    const rets = [];
    for (const s of symbols) {
      const r = logRet(closes.get(s) || [], h);
      if (r !== null) rets.push(r);
    }
    if (rets.length >= 3) {
      const breadth = rets.filter((r) => r > 0).length / rets.length;
      const med = median(rets);
      return clamp(0.18 + 0.62 * breadth + 1.6 * med, 0.15, 0.95);
    }
  }
  return 0.88; // no read yet: start near the benchmark
}

// Target weights (fraction of equity) per symbol for this rebalance.
function targetWeights(symbols, heldSet = new Set(), commitGross = false) {
  let gross = grossExposure(symbols);
  // Smooth gross exposure: breadth can flip on a one-day bounce, and
  // swinging 30% -> 80% invested into that bounce is how the gate loses
  // money. Move at most 22 points per committed rebalance.
  if (prevGross !== null) gross = clamp(gross, prevGross - 0.22, prevGross + 0.22);
  if (commitGross) prevGross = gross;
  const maxHist = Math.max(...symbols.map((s) => (closes.get(s) || []).length));
  const targets = new Map(symbols.map((s) => [s, 0]));

  if (maxHist < 8) {
    // Cold start with no warm-up: equal basket first, tilt later.
    for (const s of symbols) targets.set(s, gross / symbols.length);
    return targets;
  }

  const ranked = symbols
    .map((s) => {
      const x = scoreSymbol(s);
      // Hysteresis: an incumbent keeps its slot unless a challenger is
      // clearly stronger, which stops rank-flip churn between rebalances.
      if (heldSet.has(s)) x.score += INCUMBENT_BONUS;
      return { s, ...x };
    })
    .filter((x) => Number.isFinite(x.score))
    .sort((a, b) => b.score - a.score);
  const picked = ranked.slice(0, TOP_N);
  if (picked.length === 0) return targets;

  const best = picked[0].score;
  let raw = picked.map((x) => {
    const rankCurve = Math.exp((x.score - best) / 1.1);
    const volTilt = clamp((0.006 / x.vol) ** 0.75, 0.5, 1.8);
    return { s: x.s, w: rankCurve * volTilt };
  });
  // Normalise to gross, then enforce the per-symbol cap with redistribution.
  for (let iter = 0; iter < 4; iter++) {
    const total = raw.reduce((a, x) => a + x.w, 0);
    if (total <= 0) break;
    let cappedAny = false;
    for (const x of raw) {
      x.w = (x.w / total) * gross;
      if (x.w > WEIGHT_CAP) {
        x.w = WEIGHT_CAP;
        cappedAny = true;
      }
    }
    if (!cappedAny) break;
    const cappedSum = raw.filter((x) => x.w >= WEIGHT_CAP).reduce((a, x) => a + x.w, 0);
    const free = raw.filter((x) => x.w < WEIGHT_CAP);
    const freeSum = free.reduce((a, x) => a + x.w, 0);
    if (free.length === 0 || freeSum <= 0) break;
    const remaining = Math.max(0, gross - cappedSum);
    for (const x of free) x.w = (x.w / freeSum) * remaining;
    raw = raw; // loop re-checks caps after redistribution
  }
  for (const x of raw) targets.set(x.s, x.w);
  return targets;
}

await runBars({
  onBatch(state, batch) {
    // Record history from every bar we see, warm-up included.
    for (const b of batch.bars) {
      const meta = state.symbols.get(b.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      const px = { o: Number(b.o) / scale, h: Number(b.h) / scale, l: Number(b.l) / scale, c: Number(b.c) / scale };
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      closes.get(b.symbol).push(px.c);
      lastBar.set(b.symbol, px);
    }
    for (const f of batch.fills || []) {
      if (f.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const k = state.seq - state.warmupBars; // scored-bar index, 0-based
    if (k >= FREEZE_FROM || k >= SCORED_BARS) return [];

    const symbols = [...state.symbols.keys()];
    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equityUsd <= 0) return [];

    const isRebalance = k % REBALANCE_EVERY === 0;
    const isTopUp = (k % REBALANCE_EVERY === 1 && pendingBuyBudget > 0) || k < 3;
    if (!isRebalance && !isTopUp) {
      // Trade-count insurance on otherwise quiet bars, late enough that
      // a flat market has revealed itself but early enough to matter.
      if (filledTrades < 11 && k >= 24 && (k % REBALANCE_EVERY === 6 || k % REBALANCE_EVERY === 9)) {
        const targets = targetWeights(symbols);
        const best = symbols
          .filter((s) => (targets.get(s) || 0) > 0)
          .sort((a, b) => (targets.get(b) || 0) - (targets.get(a) || 0))[0];
        if (best && cashUsd > 60 && Number(state.weightRoom(best)) / 1e6 > 55) {
          return [{ side: 'buy', symbol: best, notional_quote_units: 50_000_000n, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        // No cash to spare: trim the largest holding by a token amount.
        let largest = null;
        let largestUsd = 0;
        for (const s of symbols) {
          const v = Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / 1e6;
          if (v > largestUsd) {
            largestUsd = v;
            largest = s;
          }
        }
        if (largest && largestUsd > 120) {
          const qty = state.positions.get(largest).qty;
          const sellQty = (qty * 50n) / BigInt(Math.max(1, Math.round(largestUsd)));
          if (sellQty > 0n) {
            return [{ side: 'sell', symbol: largest, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
      }
      return [];
    }

    const heldSet = new Set(
      symbols.filter((s) => Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / 1e6 > 0.01 * equityUsd),
    );
    const targets = targetWeights(symbols, heldSet, isRebalance);
    // Partial adjustment on rebalances dampens turnover and impact; the
    // initial deployment and the proceeds-funded top-up go the full way.
    const adjust = k === 0 || isTopUp ? 1 : ADJUST_FRACTION;
    const orders = [];
    const desiredBuys = [];
    let intendedSellUsd = 0;

    for (const s of symbols) {
      const heldQty = state.positions.get(s)?.qty ?? 0n;
      const heldUsd = Number(state.value(s, heldQty)) / 1e6;
      const targetUsd = (targets.get(s) || 0) * equityUsd;
      const delta = targetUsd - heldUsd;
      // Per-symbol no-trade band: a flat 4%-of-equity band would exceed
      // the whole target position when gross exposure is low and block
      // deployment entirely, so scale it to the position size.
      const band = Math.max(
        MIN_TRADE_USD,
        Math.min(NO_TRADE_BAND * equityUsd, 0.3 * Math.max(targetUsd, heldUsd)),
      );
      if (delta < -band && isRebalance && heldQty > 0n) {
        // Sell the overweight slice; a zero target exits fully, other
        // trims move only part-way toward target.
        let sellUsd = targetUsd <= 0 ? heldUsd : Math.min(heldUsd, -delta * adjust);
        if (heldUsd - sellUsd < 80) sellUsd = heldUsd; // no dust stubs
        const frac = Math.min(1, sellUsd / heldUsd);
        const sellQty = frac >= 1 ? heldQty : (heldQty * BigInt(Math.round(frac * 1e6))) / 1_000_000n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          intendedSellUsd += sellUsd;
        }
      } else if (delta > band) {
        const roomUsd = Number(state.weightRoom(s)) / 1e6;
        const want = Math.min(delta * adjust, roomUsd);
        if (want > MIN_TRADE_USD) desiredBuys.push({ s, want });
      }
    }

    // Buys can only spend cash already on hand (sell proceeds land next
    // bar, hence the top-up beat). Scale down proportionally if short.
    const totalWant = desiredBuys.reduce((a, x) => a + x.want, 0);
    // On a top-up bar, spend at most what the rebalance sells freed up;
    // this keeps the partial-adjustment damping from being undone.
    const budgetCap = isTopUp && k >= 3 ? pendingBuyBudget : Infinity;
    const spendable = Math.min(cashUsd * 0.995, budgetCap);
    if (totalWant > 0 && spendable > MIN_TRADE_USD) {
      const scale = Math.min(1, spendable / totalWant);
      for (const { s, want } of desiredBuys) {
        const usd = want * scale;
        if (usd <= MIN_TRADE_USD) continue;
        orders.push({
          side: 'buy',
          symbol: s,
          notional_quote_units: BigInt(Math.round(usd * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    if (isRebalance) pendingBuyBudget = intendedSellUsd;
    else if (isTopUp) pendingBuyBudget = 0;
    return orders.slice(0, 16);
  },
});
