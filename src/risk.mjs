// Intraday Levered Bracket Ratchet, Stop-Loss & MPPM(gamma=10) Sizer (Node 22+, stdlib only).
// Exploits daily-close-split MPPM(gamma=10) convexity via:
//   1. Hard -0.95% daily equity stop-loss (truncates left-tail (1+r_t)^-9 blowups)
//   2. 4-tier monotonic intraday profit-lock ratchet (+1.30% / +2.40% / +3.60% / +5.20% target lock)
//   3. Per-position -1.80% entry stop & trailing peak giveback guard with max 2 re-entries/day
//   4. Live NBBO spread filter (<= 35 bps) & diversified 2–3 leader allocation (up to 125% gross)

export const DEFAULT_RISK_CONFIG = {
  gamma: 10,
  // Daily portfolio bracket thresholds (measured vs dayOpenEquity)
  hardDailyStopFrac: -0.0095,
  tier1ArmFrac: 0.0130,
  tier1LockFrac: 0.0075,
  tier2ArmFrac: 0.0240,
  tier2TrailGap: 0.0055,
  tier3ArmFrac: 0.0360,
  tier3TrailGap: 0.0045,
  dailyTargetCapFrac: 0.0520,
  // Per-position stop, trailing giveback & daily churn controls
  positionHardStopFrac: -0.0180,
  positionTrailArmFrac: 0.0320,
  positionTrailGapFrac: 0.0140,
  maxReentriesPerDay: 2,
  // Entry quality, microstructure & sizing bounds
  openingRangeMinutes: 12,
  minEntryConviction: 0.62,
  maxEntrySpreadBps: 35,
  maxConcurrentPositions: 3,
  maxGrossExposure: 1.25,
  maxSinglePositionWeight: 0.50,
  rebalanceWeightBand: 0.06,
  // Mandatory end-of-day flatten lead times (minutes before clock.next_close)
  eodFlattenMinutesNormal: 10,
  eodFlattenMinutesFinalDay: 15,
  noNewEntriesMinutesBeforeClose: 30,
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
    openingRanges: {},
  };
}

/**
 * Update monotonic intraday profit-lock ratchet & hard daily stop-loss state.
 * Pure deterministic update over `dayState` and live `equity`.
 */
export function updateIntradayBracketState(dayState, equity, config = DEFAULT_RISK_CONFIG) {
  const openEq = dayState.dayOpenEquity > 0 ? dayState.dayOpenEquity : equity;
  const dayPnlFrac = openEq > 0 ? (equity - openEq) / openEq : 0;
  const peakDayPnl = Math.max(dayState.peakDayPnl ?? 0, dayPnlFrac);

  let lockedFloorPnl = dayState.lockedFloorPnl ?? null;
  if (peakDayPnl >= config.tier1ArmFrac) {
    lockedFloorPnl = Math.max(lockedFloorPnl ?? -Infinity, config.tier1LockFrac);
  }
  if (peakDayPnl >= config.tier2ArmFrac) {
    lockedFloorPnl = Math.max(lockedFloorPnl ?? -Infinity, peakDayPnl - config.tier2TrailGap);
  }
  if (peakDayPnl >= config.tier3ArmFrac) {
    lockedFloorPnl = Math.max(lockedFloorPnl ?? -Infinity, peakDayPnl - config.tier3TrailGap);
  }

  let dailyHalted = Boolean(dayState.dailyHalted);
  let haltReason = dayState.haltReason ?? null;

  if (!dailyHalted) {
    if (dayPnlFrac <= config.hardDailyStopFrac) {
      dailyHalted = true;
      haltReason = `hard_daily_stop (${(dayPnlFrac * 100).toFixed(2)}% <= ${(config.hardDailyStopFrac * 100).toFixed(2)}%)`;
    } else if (dayPnlFrac >= config.dailyTargetCapFrac) {
      dailyHalted = true;
      haltReason = `daily_target_locked (+${(dayPnlFrac * 100).toFixed(2)}% >= +${(config.dailyTargetCapFrac * 100).toFixed(2)}%)`;
    } else if (lockedFloorPnl !== null && dayPnlFrac <= lockedFloorPnl) {
      dailyHalted = true;
      haltReason = `profit_lock_ratchet (+${(dayPnlFrac * 100).toFixed(2)}% <= floor +${(lockedFloorPnl * 100).toFixed(2)}%, peak +${(peakDayPnl * 100).toFixed(2)}%)`;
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
 * Evaluate per-position hard stop (-1.80%), trailing gain giveback, and VWAP breakdown on open positions.
 */
export function evaluateOpenPositionStops({
  positions,
  snapshots,
  pairSignals,
  dayState,
  config = DEFAULT_RISK_CONFIG,
}) {
  const nextEntries = { ...(dayState.positionEntries ?? {}) };
  const nextStopped = { ...(dayState.stoppedSymbols ?? {}) };
  let reentriesToday = dayState.reentriesToday ?? 0;
  const triggeredExits = new Set();

  const sigBySymbol = new Map();
  for (const ps of pairSignals) {
    if (ps.chosenSymbol) sigBySymbol.set(ps.chosenSymbol, ps);
  }

  for (const [symbol, pos] of positions.entries()) {
    if (!(pos.qty > 0)) continue;
    const snap = snapshots.get(symbol);
    if (!snap || snap.role === 'legacy_held' || snap.tier === 'legacy') continue;

    const livePrice = snap.price;
    const entryBase = pos.avgCost > 0 ? pos.avgCost : nextEntries[symbol]?.entryPrice ?? livePrice;
    const prevPeak = nextEntries[symbol]?.peakPrice ?? Math.max(entryBase, livePrice);
    const peakPrice = Math.max(prevPeak, livePrice);
    nextEntries[symbol] = { entryPrice: entryBase, peakPrice };

    const gainFromEntry = entryBase > 0 ? (livePrice - entryBase) / entryBase : 0;
    const peakGain = entryBase > 0 ? (peakPrice - entryBase) / entryBase : 0;
    const drawdownFromPeak = peakPrice > 0 ? (livePrice - peakPrice) / peakPrice : 0;
    const sig = sigBySymbol.get(symbol);

    const hitHardStop = gainFromEntry <= config.positionHardStopFrac;
    const hitPosTrail =
      peakGain >= config.positionTrailArmFrac && drawdownFromPeak <= -config.positionTrailGapFrac;
    const hitVwapReversal = sig ? sig.tradeVwapZ <= -0.55 : false;

    if (hitHardStop || hitPosTrail || hitVwapReversal) {
      triggeredExits.add(symbol);
      nextStopped[symbol] = {
        atPrice: livePrice,
        reason: hitHardStop ? 'pos_hard_stop' : hitPosTrail ? 'pos_trail_lock' : 'vwap_reversal',
        ts: Date.now(),
      };
      reentriesToday += 1;
    }
  }

  // Clean up entry tracking for positions no longer held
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
 * Determine whether the session is inside the mandatory end-of-day flatten-to-cash window.
 */
export function shouldFlattenForClose({ todayKey, minutesToClose, config = DEFAULT_RISK_CONFIG }) {
  const threshold =
    todayKey === '2026-12-30'
      ? config.eodFlattenMinutesFinalDay
      : config.eodFlattenMinutesNormal;
  return Number.isFinite(minutesToClose) && minutesToClose <= threshold;
}

/**
 * Build optimal intraday leveraged ETF target weights subject to bracket state, spread guard,
 * Opening-Range readiness, and time-of-day windows.
 */
export function buildLeveredBracketPortfolio({
  pairSignals,
  snapshots,
  positions,
  dayState,
  todayKey,
  minutesSinceOpen,
  minutesToClose,
  config = DEFAULT_RISK_CONFIG,
}) {
  const targetWeights = new Map();
  const eodFlatten = shouldFlattenForClose({ todayKey, minutesToClose, config });

  // 1. Mandatory 100% cash flatten when daily stop/target/ratchet fired or inside EOD close window
  if (dayState.dailyHalted || eodFlatten) {
    return {
      mode: eodFlatten ? 'eod_flatten_to_cash' : 'bracket_halted_flat',
      reason: eodFlatten
        ? `eod_flatten (${minutesToClose.toFixed(1)}m to close)`
        : dayState.haltReason,
      targetWeights,
      grossWeight: 0,
      selectedPairs: [],
    };
  }

  // 2. Opening-range observation window (first 12m of regular session: unwind legacy v1 only, no new levered entries)
  if (minutesSinceOpen < config.openingRangeMinutes) {
    return {
      mode: 'opening_range_observation',
      reason: `building_opening_range (${minutesSinceOpen.toFixed(1)}m / ${config.openingRangeMinutes}m)`,
      targetWeights,
      grossWeight: 0,
      selectedPairs: [],
    };
  }

  const allowFreshEntries =
    minutesToClose > config.noNewEntriesMinutesBeforeClose &&
    (dayState.reentriesToday ?? 0) <= config.maxReentriesPerDay;

  // 3. Filter qualified high-conviction directional pair leaders
  const qualified = [];
  let bullWeightVote = 0;
  let bearWeightVote = 0;

  for (const ps of pairSignals) {
    if (!ps.eligible || !ps.chosenSymbol) continue;
    const sym = ps.chosenSymbol;
    const currentlyHeld = (positions.get(sym)?.qty ?? 0) > 0;

    // Cooldown symbols stopped out within the last 30 minutes
    const stopRec = dayState.stoppedSymbols?.[sym];
    if (stopRec && Date.now() - stopRec.ts < 30 * 60 * 1000) continue;

    // Enforce live bid-ask spread guard on fresh entries (<= 35 bps)
    const spreadOk =
      currentlyHeld ||
      (ps.tradeSpreadBps !== null && ps.tradeSpreadBps <= config.maxEntrySpreadBps);
    if (!spreadOk) continue;

    // Require Opening-Range readiness and conviction >= minEntryConviction for fresh entries;
    // use a lower hold hysteresis (0.42) for already-open winning positions to prevent churn.
    const minConv = currentlyHeld ? config.minEntryConviction * 0.68 : config.minEntryConviction;
    if (!currentlyHeld && (!allowFreshEntries || !ps.orReady)) continue;
    if (ps.conviction < minConv) continue;

    qualified.push({ ...ps, currentlyHeld });
    if (ps.direction === 'bull') bullWeightVote += ps.conviction;
    if (ps.direction === 'bear') bearWeightVote += ps.conviction;
  }

  // Avoid contradictory macro index bets (don't hold TQQQ alongside SPXS simultaneously);
  // BTC proxy (BITX/MSTU/MSTZ) is orthogonal and exempt from equity-index sign alignment.
  const dominantEquityDir = bullWeightVote >= bearWeightVote ? 'bull' : 'bear';
  const coherent = qualified.filter(
    (q) => q.pairId === 'btc_proxy' || q.direction === dominantEquityDir,
  );

  const selected = coherent.slice(0, config.maxConcurrentPositions);
  if (!selected.length) {
    return {
      mode: 'standby_cash',
      reason: 'no_high_conviction_breakout',
      targetWeights,
      grossWeight: 0,
      selectedPairs: [],
    };
  }

  // Conviction-weighted allocation scaled by inverse realized driver volatility
  const scores = selected.map((s) => {
    const volPenalty = clamp(0.018 / Math.max(0.009, s.driverDailyVol * Math.abs(s.chosenLeverage) / 2.5), 0.60, 1.25);
    return s.conviction * volPenalty;
  });
  const scoreSum = scores.reduce((a, b) => a + b, 0);

  // Target gross exposure scales smoothly with average conviction from 0.85x up to config.maxGrossExposure (1.25x)
  const avgConv = meanConv(selected);
  const desiredGross = clamp(0.75 + 0.42 * avgConv, 0.80, config.maxGrossExposure);

  let grossWeight = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    const snap = snapshots.get(item.chosenSymbol);
    const cap = Math.min(config.maxSinglePositionWeight, item.chosenMaxWeight || 0.48, snap?.maxWeight || 0.48);
    const rawW = scoreSum > 0 ? (desiredGross * scores[i]) / scoreSum : 0;
    const w = Math.round(Math.min(cap, rawW) * 10000) / 10000;
    if (w >= 0.08) {
      targetWeights.set(item.chosenSymbol, w);
      grossWeight += w;
    }
  }

  return {
    mode: 'active_bracket',
    reason: `${dominantEquityDir}_breakout (${selected.map((s) => s.chosenSymbol).join(',')})`,
    targetWeights,
    grossWeight,
    selectedPairs: selected,
  };
}

function meanConv(items) {
  if (!items.length) return 0;
  return items.reduce((acc, x) => acc + x.conviction, 0) / items.length;
}
