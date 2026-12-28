// Meridian VWAP Alpha v3 — MPPM(gamma=10) Low-Variance 1x Risk & Intraday Ratchet Controller (Node 22+).
// Enforces:
//   - >= 75.0% USD cash reserve (<= 25.0% = $25,000 max total gross stock exposure)
//   - <= 7.5% ($7,500) max per symbol across at most 4 uncorrelated sector/asset buckets
//   - Tight -0.22% daily split hard stop from dayOpenEquity (flattens 100% to cash for session)
//   - Early 4-tier daily profit-lock ratchet:
//       +0.12% -> lock +0.05% | +0.25% -> lock +0.15% | +0.48% -> lock +0.33% | +0.85% -> lock +0.62%
//   - Skip chaotic opening 15m (09:30–09:45 NY) & mandatory 100% cash flatten at 15:50 NY (0 overnight risk)

export const DEFAULT_RISK_CONFIG = {
  gamma: 10,
  // Strict MPPM(gamma=10) capital & concentration caps
  minCashReserveWeight: 0.75,
  maxGrossExposure: 0.25,
  maxSinglePositionWeight: 0.075,
  maxConcurrentPositions: 4,
  // Signal & microstructure entry gates
  minKaufmanEr: 0.28,
  minSignalScore: 0.48,
  maxEntrySpreadBps: 6.0,
  rebalanceWeightBand: 0.015,
  // Tight daily split stop & 4-tier profit-lock ratchet (vs dayOpenEquity)
  hardDailyStopFrac: -0.0022,
  ratchetTiers: [
    { arm: 0.0012, lock: 0.0005 },
    { arm: 0.0025, lock: 0.0015 },
    { arm: 0.0048, lock: 0.0033 },
    { arm: 0.0085, lock: 0.0062 },
  ],
  highProfitTrailArmFrac: 0.0110,
  highProfitTrailGapFrac: 0.0022,
  // Per-position 1x risk guard
  positionHardStopFrac: -0.0075,
  minHoldMinutesForSoftExit: 8,
  maxReentriesPerDay: 3,
  // Session window gates (America/New_York)
  openingSkipMinutes: 15,
  eodFlattenMinutesNormal: 10,
  eodFlattenMinutesFinalDay: 15,
  noNewEntriesMinutesBeforeClose: 25,
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Exact offline MPPM(gamma) estimator matching make.fun's sealed scorer formula over daily splits. */
export function estimateMppm(dailyReturns, dailyRfs = [], gamma = 10) {
  if (!dailyReturns.length) return 0;
  let sumG = 0;
  for (let t = 0; t < dailyReturns.length; t++) {
    const r = dailyReturns[t];
    const rf = dailyRfs[t] ?? dailyRfs[0] ?? 0;
    if (1 + r <= 0) return -100;
    sumG += ((1 + r) / (1 + rf)) ** (1 - gamma);
  }
  return (252 / (1 - gamma)) * Math.log(sumG / dailyReturns.length);
}

export function createFreshDayBracket(todayKey, equity) {
  return {
    day: todayKey,
    dayOpenEquity: equity,
    peakDayPnl: 0,
    lockedFloorPnl: null,
    dailyHalted: false,
    haltReason: null,
    reentriesToday: 0,
    stoppedSymbols: {},
    positionEntries: {},
  };
}

/**
 * Update monotonic 4-tier intraday profit-lock ratchet & -0.22% hard daily stop-loss state.
 */
export function updateIntradayBracketState(dayState, equity, config = DEFAULT_RISK_CONFIG) {
  const openEq = dayState.dayOpenEquity > 0 ? dayState.dayOpenEquity : equity;
  const dayPnlFrac = openEq > 0 ? (equity - openEq) / openEq : 0;
  const peakDayPnl = Math.max(dayState.peakDayPnl ?? 0, dayPnlFrac);

  let lockedFloorPnl = dayState.lockedFloorPnl ?? null;
  for (const tier of config.ratchetTiers) {
    if (peakDayPnl >= tier.arm) {
      lockedFloorPnl = Math.max(lockedFloorPnl ?? -Infinity, tier.lock);
    }
  }
  if (peakDayPnl >= config.highProfitTrailArmFrac) {
    lockedFloorPnl = Math.max(
      lockedFloorPnl ?? -Infinity,
      peakDayPnl - config.highProfitTrailGapFrac,
    );
  }

  let dailyHalted = Boolean(dayState.dailyHalted);
  let haltReason = dayState.haltReason ?? null;

  if (!dailyHalted) {
    if (dayPnlFrac <= config.hardDailyStopFrac) {
      dailyHalted = true;
      haltReason = `hard_daily_stop (${(dayPnlFrac * 100).toFixed(3)}% <= ${(config.hardDailyStopFrac * 100).toFixed(2)}%)`;
    } else if (lockedFloorPnl !== null && dayPnlFrac <= lockedFloorPnl) {
      dailyHalted = true;
      haltReason = `profit_lock_ratchet (+${(dayPnlFrac * 100).toFixed(3)}% <= floor +${(lockedFloorPnl * 100).toFixed(2)}%, peak +${(peakDayPnl * 100).toFixed(2)}%)`;
    }
  }

  return {
    ...dayState,
    dayPnlFrac,
    peakDayPnl,
    lockedFloorPnl,
    dailyHalted,
    haltReason,
  };
}

/**
 * Evaluate per-position -0.75% hard stop and Session VWAP breakdown on open 1x positions.
 */
export function evaluateOpenPositionStops({
  positions,
  snapshots,
  signals,
  dayState,
  config = DEFAULT_RISK_CONFIG,
}) {
  const nextEntries = { ...(dayState.positionEntries ?? {}) };
  const nextStopped = { ...(dayState.stoppedSymbols ?? {}) };
  let reentriesToday = dayState.reentriesToday ?? 0;
  const triggeredExits = new Set();

  const sigBySymbol = new Map(signals.map((s) => [s.symbol, s]));

  for (const [symbol, pos] of positions.entries()) {
    if (!(pos.qty > 0)) continue;
    const snap = snapshots.get(symbol);
    if (!snap || snap.role === 'legacy_held' || snap.tier === 'legacy') continue;

    const livePrice = snap.price;
    const entryBase = pos.avgCost > 0 ? pos.avgCost : nextEntries[symbol]?.entryPrice ?? livePrice;
    const prevPeak = nextEntries[symbol]?.peakPrice ?? Math.max(entryBase, livePrice);
    const openedAtMs = nextEntries[symbol]?.openedAtMs ?? Date.now();
    const peakPrice = Math.max(prevPeak, livePrice);
    nextEntries[symbol] = { entryPrice: entryBase, peakPrice, openedAtMs };

    const gainFromEntry = entryBase > 0 ? (livePrice - entryBase) / entryBase : 0;
    const heldMinutes = (Date.now() - openedAtMs) / 60000;
    const sig = sigBySymbol.get(symbol);

    const hitHardStop = gainFromEntry <= config.positionHardStopFrac;
    const minSoftHold = config.minHoldMinutesForSoftExit ?? 8;
    const hitVwapBreak =
      heldMinutes >= minSoftHold && sig ? sig.vwapZ <= -0.25 && !sig.bullAligned : false;

    if (hitHardStop || hitVwapBreak) {
      triggeredExits.add(symbol);
      nextStopped[symbol] = {
        atPrice: livePrice,
        reason: hitHardStop ? 'pos_hard_stop' : 'vwap_trend_break',
        ts: Date.now(),
      };
      reentriesToday += 1;
    }
  }

  for (const sym of Object.keys(nextEntries)) {
    if (!positions.has(sym) || !(positions.get(sym).qty > 0)) {
      delete nextEntries[sym];
    }
  }

  return {
    triggeredExits,
    dayState: {
      ...dayState,
      reentriesToday,
      stoppedSymbols: nextStopped,
      positionEntries: nextEntries,
    },
  };
}

/**
 * Mandatory 15:50 America/New_York auto-flatten (10m before regular 16:00 close; 15m on final day 2026-12-30).
 */
export function shouldFlattenForClose({
  todayKey,
  minutesToClose,
  nyMinutesOfDay = null,
  config = DEFAULT_RISK_CONFIG,
}) {
  const threshold =
    todayKey === '2026-12-30'
      ? config.eodFlattenMinutesFinalDay
      : config.eodFlattenMinutesNormal;
  if (Number.isFinite(minutesToClose) && minutesToClose <= threshold) {
    return true;
  }
  // Explicit 15:50 America/New_York wall-clock backstop (15:45 on final day 2026-12-30)
  const nyCutoff = todayKey === '2026-12-30' ? 15 * 60 + 45 : 15 * 60 + 50;
  if (Number.isFinite(nyMinutesOfDay) && nyMinutesOfDay >= nyCutoff) {
    return true;
  }
  return false;
}

/**
 * Construct low-variance MPPM(gamma=10) 1x portfolio weights:
 *   - >= 75% USD cash reserve (<= 25% gross stock exposure)
 *   - <= 7.5% per symbol, max 4 uncorrelated buckets
 *   - ER >= 0.28, spread <= 6 bps, VWAP + 5m/15m EMA aligned
 */
export function buildV3Portfolio({
  signals,
  snapshots,
  positions,
  dayState,
  todayKey,
  minutesSinceOpen,
  minutesToClose,
  nyMinutesOfDay = null,
  config = DEFAULT_RISK_CONFIG,
}) {
  const targetWeights = new Map();
  const maxGrossAllowed = Math.min(config.maxGrossExposure, 1 - config.minCashReserveWeight);
  const eodFlatten = shouldFlattenForClose({
    todayKey,
    minutesToClose,
    nyMinutesOfDay,
    config,
  });

  if (dayState.dailyHalted || eodFlatten) {
    return {
      mode: eodFlatten ? 'eod_flatten_to_cash' : 'bracket_halted_flat',
      reason: eodFlatten
        ? `eod_1550_flatten (${minutesToClose.toFixed(1)}m to close)`
        : dayState.haltReason,
      targetWeights,
      grossWeight: 0,
      cashReserveWeight: 1.0,
      selected: [],
    };
  }

  // Skip chaotic first 15 minutes (09:30–09:45 America/New_York)
  if (minutesSinceOpen < config.openingSkipMinutes) {
    return {
      mode: 'opening_15m_skip',
      reason: `skipping_opening_noise (${minutesSinceOpen.toFixed(1)}m / ${config.openingSkipMinutes}m)`,
      targetWeights,
      grossWeight: 0,
      cashReserveWeight: 1.0,
      selected: [],
    };
  }

  const allowFreshEntries =
    minutesToClose > config.noNewEntriesMinutesBeforeClose &&
    (dayState.reentriesToday ?? 0) <= config.maxReentriesPerDay;

  // Select up to 4 uncorrelated bucket leaders
  const selected = [];
  const usedBuckets = new Set();

  for (const sig of signals) {
    if (selected.length >= config.maxConcurrentPositions) break;
    if (!sig.eligible || usedBuckets.has(sig.bucket)) continue;

    const currentlyHeld = (positions.get(sig.symbol)?.qty ?? 0) > 0;
    const stopRec = dayState.stoppedSymbols?.[sig.symbol];
    if (stopRec && Date.now() - stopRec.ts < 30 * 60 * 1000) continue;

    // Enforce tight <= 6.0 bps spread filter on fresh entries
    const spreadOk =
      currentlyHeld ||
      (sig.spreadBps !== null && sig.spreadBps <= config.maxEntrySpreadBps);
    if (!spreadOk) continue;

    if (currentlyHeld) {
      // Hold open winner while still above VWAP or positive EMA structure (hysteresis prevents churn)
      if (sig.vwapZ < -0.10 || !sig.regimePermitted) continue;
    } else {
      if (!allowFreshEntries) continue;
      if (sig.kaufmanEr < config.minKaufmanEr || sig.score < config.minSignalScore) continue;
    }

    usedBuckets.add(sig.bucket);
    selected.push({ ...sig, currentlyHeld });
  }

  if (!selected.length) {
    return {
      mode: 'standby_cash',
      reason: 'awaiting_vwap_er_alignment',
      targetWeights,
      grossWeight: 0,
      cashReserveWeight: 1.0,
      selected: [],
    };
  }

  // Inverse-volatility & score-weighted sizing inside the strict <= 25% gross & <= 7.5% single-symbol budget
  const rawScores = selected.map((s) => {
    const invVol = clamp(0.16 / Math.max(0.09, s.annVol), 0.65, 1.35);
    return Math.max(0.35, s.score) * invVol;
  });
  const scoreSum = rawScores.reduce((a, b) => a + b, 0);
  // Scale gross budget by number of diversified buckets found (1 bucket -> <=7.5%, 2 -> <=15%, 3 -> <=21%, 4 -> <=25%)
  const bucketGrossCap = Math.min(maxGrossAllowed, selected.length * config.maxSinglePositionWeight);

  let grossWeight = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    const snap = snapshots.get(item.symbol);
    const symCap = Math.min(config.maxSinglePositionWeight, snap?.maxWeight ?? config.maxSinglePositionWeight);
    const rawW = scoreSum > 0 ? (bucketGrossCap * rawScores[i]) / scoreSum : 0;
    const capped = Math.min(symCap, rawW, Math.max(0, maxGrossAllowed - grossWeight));
    const w = Math.floor(Math.max(0, capped) * 10000 + 1e-9) / 10000;
    if (w >= 0.02) {
      targetWeights.set(item.symbol, w);
      grossWeight += w;
    }
  }

  // Hard invariant enforcement: >= 75.00% cash reserve, <= 25.00% gross, <= 7.50% per symbol, <= 4 positions
  const roundedGross = Math.min(0.25, Math.round(grossWeight * 10000) / 10000);
  return {
    mode: 'active_vwap_1x',
    reason: `aligned_1x (${selected.map((s) => s.symbol).join(',')})`,
    targetWeights,
    grossWeight: roundedGross,
    cashReserveWeight: Math.round(Math.max(0.75, 1 - roundedGross) * 10000) / 10000,
    selected,
  };
}
