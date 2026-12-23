// Portfolio optimizer & risk controller for annualized MPPM(gamma=10) (Node 22+, stdlib only).
// Implements fractional-Kelly gamma=10 mean-variance sizing, Ledoit-Wolf shrunk covariance
// volatility targeting (~6.8% annualized vol), 3-tier drawdown braking, and T-bill reserve carry.

import { computeLogReturns } from './signals.mjs';

export const DEFAULT_RISK_CONFIG = {
  gamma: 10,
  kellyFraction: 0.52,
  targetAnnualVol: 0.068,
  maxActiveGrossWeight: 0.52,
  maxReserveGrossWeight: 0.68,
  minCashBufferWeight: 0.05,
  minActiveSlices: 7,
  maxActiveSlices: 10,
  activeRebalanceBand: 0.012,
  reserveRebalanceBand: 0.080,
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Exact offline MPPM(gamma) estimator matching make.fun's sealed scorer formula. */
export function estimateMppm(dailyReturns, dailyRfs = [], gamma = 10) {
  if (!dailyReturns.length) return 0;
  let sumG = 0;
  for (let t = 0; t < dailyReturns.length; t++) {
    const r = dailyReturns[t];
    const rf = dailyRfs[t] ?? dailyRfs[0] ?? 0;
    if (1 + r <= 0) return -100;
    sumG += ((1 + r) / (1 + rf)) ** (1 - gamma);
  }
  const avgG = sumG / dailyReturns.length;
  return (252 / (1 - gamma)) * Math.log(avgG);
}

/** Compute shrunk pairwise correlation between two return series. */
function shrunkCorrelation(retsA, retsB, shrinkage = 0.35, priorCorr = 0.35) {
  const n = Math.min(retsA.length, retsB.length);
  if (n < 8) return priorCorr;
  const a = retsA.slice(-n);
  const b = retsB.slice(-n);
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  if (va <= 1e-12 || vb <= 1e-12) return 0;
  const rawCorr = clamp(cov / Math.sqrt(va * vb), -0.95, 0.99);
  return (1 - shrinkage) * rawCorr + shrinkage * priorCorr;
}

/** Evaluate 3-tier intraday & peak-to-trough drawdown brake. */
export function evaluateDrawdownBrake({ equity, peakEquity, dayOpenEquity }) {
  const peak = Math.max(equity, peakEquity || equity);
  const openEq = dayOpenEquity || equity;
  const peakDrawdown = peak > 0 ? Math.max(0, (peak - equity) / peak) : 0;
  const intradayDip = openEq > 0 ? Math.max(0, (openEq - equity) / openEq) : 0;

  if (peakDrawdown >= 0.020 || intradayDip >= 0.013) {
    return { tier: 3, label: 'circuit_breaker', volMultiplier: 0.0, peakDrawdown, intradayDip };
  }
  if (peakDrawdown >= 0.0135 || intradayDip >= 0.0085) {
    return { tier: 2, label: 'defensive_brake', volMultiplier: 0.25, peakDrawdown, intradayDip };
  }
  if (peakDrawdown >= 0.0075 || intradayDip >= 0.0045) {
    return { tier: 1, label: 'caution_trim', volMultiplier: 0.60, peakDrawdown, intradayDip };
  }
  return { tier: 0, label: 'normal', volMultiplier: 1.0, peakDrawdown, intradayDip };
}

/**
 * Construct optimal MPPM(gamma=10) target weights across active US equities/ETFs and T-bill reserve.
 */
export function buildTargetPortfolio({
  signals,
  snapshots,
  regime,
  equity,
  peakEquity,
  dayOpenEquity,
  dailyRf = 0.00017,
  config = DEFAULT_RISK_CONFIG,
}) {
  const annRf = dailyRf * 252;
  const brake = evaluateDrawdownBrake({ equity, peakEquity, dayOpenEquity });
  const effectiveTargetVol = config.targetAnnualVol * brake.volMultiplier * (regime?.riskScalar ?? 1.0);

  const spySnap = snapshots.get('SPY');
  const spyRets = spySnap ? computeLogReturns(spySnap.dailyBars.slice(-35)) : [];

  // Rank eligible active candidates by gamma=10 Kelly utility * diversification bonus vs SPY
  const activeCandidates = [];
  for (const [symbol, sig] of signals.entries()) {
    if (sig.tier === 'reserve' || !sig.eligible) continue;
    const snap = snapshots.get(symbol);
    if (!snap) continue;
    const dailyRets = computeLogReturns(snap.dailyBars.slice(-35));
    const priorCorr = sig.tier === 'macro' ? 0.05 : 0.50;
    const corrToSpy =
      symbol === 'SPY' ? 1.0 : shrunkCorrelation(dailyRets, spyRets, 0.30, priorCorr);
    // Low/negative SPY correlation boosts marginal MPPM(10) contribution (1.0x at corr=1 -> 1.35x at corr<=0)
    const divBonus = clamp(1.35 - 0.35 * Math.max(0, corrToSpy), 0.95, 1.40);

    const rawKelly =
      config.kellyFraction *
      divBonus *
      (sig.expectedExcessAnn / (config.gamma * sig.annVol * sig.annVol));
    if (rawKelly > 0.004) {
      activeCandidates.push({
        symbol,
        tier: sig.tier,
        maxWeight: snap.maxWeight ?? 0.10,
        annVol: sig.annVol,
        expectedExcessAnn: sig.expectedExcessAnn,
        corrToSpy,
        rawKelly,
        dailyRets,
      });
    }
  }

  activeCandidates.sort((a, b) => b.rawKelly - a.rawKelly);
  const selected =
    brake.tier === 3 ? [] : activeCandidates.slice(0, config.maxActiveSlices);

  const targetWeights = new Map();
  for (const [symbol] of snapshots.entries()) {
    targetWeights.set(symbol, 0);
  }

  // Cap per-asset weights & gross active sleeve weight
  let activeSum = 0;
  for (const item of selected) {
    const w = Math.min(item.rawKelly, item.maxWeight);
    item.weight = w;
    activeSum += w;
  }

  if (activeSum > config.maxActiveGrossWeight && activeSum > 0) {
    const scale = config.maxActiveGrossWeight / activeSum;
    for (const item of selected) item.weight *= scale;
  }

  // Compute full Ledoit-Wolf shrunk portfolio annualized volatility across active sleeve
  const calcActiveAnnVol = (items) => {
    let portVar = 0;
    for (let i = 0; i < items.length; i++) {
      for (let j = 0; j < items.length; j++) {
        const wi = items[i].weight;
        const wj = items[j].weight;
        if (i === j) {
          portVar += wi * wj * items[i].annVol * items[j].annVol;
        } else {
          const prior =
            items[i].tier === 'macro' || items[j].tier === 'macro' ? 0.08 : 0.45;
          const corr = shrunkCorrelation(items[i].dailyRets, items[j].dailyRets, 0.30, prior);
          portVar += wi * wj * items[i].annVol * items[j].annVol * corr;
        }
      }
    }
    return Math.sqrt(Math.max(0, portVar));
  };

  let estActiveAnnVol = calcActiveAnnVol(selected);
  if (estActiveAnnVol > effectiveTargetVol && estActiveAnnVol > 1e-8) {
    const volScale = effectiveTargetVol / estActiveAnnVol;
    for (const item of selected) item.weight *= volScale;
    estActiveAnnVol = calcActiveAnnVol(selected);
  }

  activeSum = 0;
  for (const item of selected) {
    const w = Math.round(item.weight * 10000) / 10000;
    if (w >= 0.01) {
      targetWeights.set(item.symbol, w);
      activeSum += w;
    }
  }

  // Allocate idle capital across zero-variance T-bill / box-spread ETFs (SGOV, BIL, BOXX)
  // so uninvested cash earns the T-bill risk-free rate instead of suffering -rf MPPM drag.
  const availableForReserve = Math.max(
    0,
    Math.min(config.maxReserveGrossWeight, 1 - config.minCashBufferWeight - activeSum),
  );
  const reservePool = [
    { symbol: 'SGOV', share: 0.38, cap: 0.26 },
    { symbol: 'BIL', share: 0.34, cap: 0.24 },
    { symbol: 'BOXX', share: 0.28, cap: 0.22 },
  ].filter((r) => signals.get(r.symbol)?.eligible);

  let reserveSum = 0;
  if (availableForReserve >= 0.04 && reservePool.length > 0) {
    const shareNorm = reservePool.reduce((s, r) => s + r.share, 0);
    for (const r of reservePool) {
      const w = Math.min(
        r.cap,
        Math.round(((availableForReserve * r.share) / shareNorm) * 10000) / 10000,
      );
      if (w >= 0.015) {
        targetWeights.set(r.symbol, w);
        reserveSum += w;
      }
    }
  }

  const cashWeight = Math.max(0, 1 - activeSum - reserveSum);

  // Expected portfolio excess return vs rf benchmark (explicitly penalizing 0%-yield USD cash by -annRf)
  let estExcessAnn = -cashWeight * annRf;
  for (const [symbol, w] of targetWeights.entries()) {
    if (w <= 0) continue;
    const sig = signals.get(symbol);
    if (!sig) continue;
    if (sig.tier === 'reserve') {
      // Short-Treasury / box ETFs track rf within ~12 bps annualized net of expense ratio
      estExcessAnn += w * (-0.0012);
    } else {
      estExcessAnn += w * sig.expectedExcessAnn;
    }
  }
  const projectedMppm10 = estExcessAnn - 0.5 * config.gamma * estActiveAnnVol * estActiveAnnVol;

  return {
    targetWeights,
    activeWeightSum: activeSum,
    reserveWeightSum: reserveSum,
    cashWeight,
    estPortfolioAnnVol: estActiveAnnVol,
    estExcessAnnReturn: estExcessAnn,
    projectedMppm10,
    brake,
  };
}
