// Northbridge Equity Desk v4 — Bidirectional (Bull + Bear) 1x MPPM(gamma=10) Risk & Final-Day Ratchet Controller.
// Enforces:
//   - >= 75.0% USD cash/collateral reserve (<= 25.0% = $25,000 max total gross long+short stock exposure)
//   - <= 7.5% ($7,500) max abs weight per symbol across at most 4 uncorrelated sector/index buckets
//   - Final-Day 5-Split rf-Exact Profit-Lock Ratchet on fresh $100,000.00 Genesis agent:
//       * NEVER profit-halt below $100,105.00 (unarmed while racePeakEquity < $100,115.00)
//       * Once racePeakEquity >= $100,115.00 (5-split mppm_gamma10 >= +0.015 > 0 net of 5 days of rf!),
//         arms hard par-protecting trailing floor at Math.max(100096, racePeakEquity - 32)
//       * Disciplined -0.20% (-$200) hard daily split stop from dayOpenEquity
//   - Signed per-position stop-loss (-0.65%) & trailing profit shield (+0.80% arm / 0.35% gap) + >= 15m min soft hold
//   - 45-minute per-symbol exit cooldown (zero chop-flipping) & mandatory 15:50 ET (20:50Z) 100% cash EOD flatten

export const DEFAULT_RISK_CONFIG = {
  gamma: 10,
  // Strict MPPM(gamma=10) capital & concentration caps
  minCashReserveWeight: 0.75,
  maxGrossExposure: 0.25,
  maxSinglePositionWeight: 0.075,
  maxConcurrentPositions: 4,
  // Bidirectional signal & tight-spread anti-churn microstructure gates
  minKaufmanEr: 0.30,
  minBearKaufmanEr: 0.36,
  minSignalScore: 0.52,
  maxEntrySpreadBps: 3.5,
  maxInverseSpreadBps: 4.5,
  rebalanceWeightBand: 0.045,
  symbolCooldownMs: 45 * 60 * 1000,
  minRebalanceIntervalMs: 15 * 60 * 1000,
  // Final-Day 5-Split rf-Exact Profit-Lock Ratchet ($100,000 fresh Genesis equity; 5-day rf par ~$100,085.26)
  raceStartEquity: 100_000,
  parNoHaltBelowEquity: 100_105,
  parArmEquity: 100_115,
  parMinLockEquity: 100_096,
  parTrailDollars: 32,
  minFillsBeforeProfitHalt: 12,
  // Disciplined daily split hard stop (-0.20% from dayOpenEquity = -$200.00 max risk)
  hardDailyStopFrac: -0.0020,
  // Signed per-position 1x risk guard & winner giveback shield (works symmetrically on longs and shorts)
  positionHardStopFrac: -0.0065,
  positionTrailArmFrac: 0.0080,
  positionTrailGapFrac: 0.0035,
  minHoldMinutesForSoftExit: 15,
  maxReentriesPerDay: 3,
  // Session window gates (America/New_York)
  openingSkipMinutes: 15,
  eodFlattenMinutesNormal: 10,
  eodFlattenMinutesFinalDay: 10,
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
    racePeakEquity: equity,
    peakDayPnl: 0,
    lockedFloorPnl: null,
    lockedFloorEquity: null,
    mppmParEquity: 100_000,
    dailyHalted: false,
    haltReason: null,
    reentriesToday: 0,
    stoppedSymbols: {},
    positionEntries: {},
  };
}

/**
 * Closed-form final-split close_equity required for 5-split MPPM(gamma=10) > 0 given prior completed splits.
 * When priorSplits is empty (or rf == 0 on $100k), returns $100,000.00; with 4 prior splits carrying
 * daily rf ~ 0.00016984 and open_equity = $99,858.27, returns ~$100,089.22 so we never lock negative MPPM(10)!
 */
export function computeExactMppmParEquity(
  priorSplits = [],
  dayOpenEquity = 100_000,
  todayRf = 0.00016984127,
  gamma = 10,
) {
  if (!Array.isArray(priorSplits) || priorSplits.length === 0) {
    return 100_000;
  }
  const T = priorSplits.length + 1;
  let sumPriorG = 0;
  for (const s of priorSplits) {
    const r = Number(s.return ?? 0);
    const rf = Number(s.rf ?? 0);
    if (1 + r <= 0) return Infinity;
    sumPriorG += ((1 + r) / (1 + rf)) ** (1 - gamma);
  }
  const remainingBudgetG = T - sumPriorG;
  if (remainingBudgetG <= 0) return Infinity;
  const requiredGrossExcess = remainingBudgetG ** (1 / (1 - gamma));
  const requiredCloseEq = dayOpenEquity * (1 + todayRf) * requiredGrossExcess;
  return Math.max(100_000, requiredCloseEq);
}

/**
 * Update Final-Day 5-Split rf-Exact Profit-Lock Ratchet & -0.20% (-$200) Hard Daily Stop-Loss.
 *   - Below Arm ($100,115.00): NEVER profit-halt below $100,105.00 (lockedFloorEquity remains null while peak < $100,115).
 *   - Par-Crossing Arm (racePeakEquity >= $100,115.00, where 5-split MPPM(gamma=10) >= +0.015 > 0 net of 5 days of rf):
 *     Immediately arms hard par-protecting trailing floor at Math.max(100096, racePeakEquity - 32)
 *     (and >= mppmParEquity + 10.5 if cumulative rf hurdle ever exceeds $100,085.50).
 *   - Hard Daily Stop: -0.20% (-$200.00) from dayOpenEquity flattens 100% to USD cash immediately.
 */
export function updateIntradayBracketState(
  dayState,
  equity,
  config = DEFAULT_RISK_CONFIG,
  priorSplits = [],
  todayRf = 0.00016984127,
) {
  const openEq = dayState.dayOpenEquity > 0 ? dayState.dayOpenEquity : equity;
  const dayPnlFrac = openEq > 0 ? (equity - openEq) / openEq : 0;
  const peakDayPnl = Math.max(dayState.peakDayPnl ?? 0, dayPnlFrac);
  const racePeakEquity = Math.max(dayState.racePeakEquity ?? openEq, equity);

  const mppmParEquity = computeExactMppmParEquity(priorSplits, openEq, todayRf, config.gamma);
  const parNoHaltBelow = config.parNoHaltBelowEquity ?? 100_105;
  const baseArm = Math.max(parNoHaltBelow + 10, config.parArmEquity ?? 100_115);
  const effectiveArmEquity = Math.max(baseArm, mppmParEquity + 28);
  const effectiveMinLockEquity = Math.max(config.parMinLockEquity ?? 100_096, mppmParEquity + 10.5);
  const trailDollars = config.parTrailDollars ?? 32;

  let lockedFloorEquity = dayState.lockedFloorEquity ?? null;
  if (racePeakEquity >= effectiveArmEquity) {
    const candidateFloor = Math.max(effectiveMinLockEquity, racePeakEquity - trailDollars);
    lockedFloorEquity = Math.max(lockedFloorEquity ?? -Infinity, candidateFloor);
  }

  let lockedFloorPnl = dayState.lockedFloorPnl ?? null;
  if (racePeakEquity >= effectiveArmEquity && lockedFloorEquity !== null && openEq > 0) {
    lockedFloorPnl = Math.max(lockedFloorPnl ?? -Infinity, (lockedFloorEquity - openEq) / openEq);
  }

  let dailyHalted = Boolean(dayState.dailyHalted);
  let haltReason = dayState.haltReason ?? null;

  if (!dailyHalted) {
    if (dayPnlFrac <= config.hardDailyStopFrac) {
      dailyHalted = true;
      haltReason = `hard_daily_stop (${(dayPnlFrac * 100).toFixed(3)}% <= ${(config.hardDailyStopFrac * 100).toFixed(2)}%)`;
    } else if (
      lockedFloorEquity !== null &&
      racePeakEquity >= effectiveArmEquity &&
      racePeakEquity >= parNoHaltBelow &&
      equity <= lockedFloorEquity
    ) {
      dailyHalted = true;
      haltReason = `par_profit_lock_ratchet (eq=$${equity.toFixed(2)} <= floor=$${lockedFloorEquity.toFixed(2)}, peak=$${racePeakEquity.toFixed(2)}, mppmPar=$${mppmParEquity.toFixed(2)})`;
    }
  }

  return {
    ...dayState,
    dayPnlFrac,
    peakDayPnl,
    racePeakEquity,
    mppmParEquity,
    effectiveArmEquity,
    effectiveMinLockEquity,
    lockedFloorEquity,
    lockedFloorPnl,
    dailyHalted,
    haltReason,
  };
}

/**
 * Evaluate signed per-position -0.65% hard stop, +0.80%/-0.35% winner trailing lock, and >= 15m Session VWAP reversal
 * symmetrically across both 1x LONG (pos.qty > 0) and 1x SHORT (pos.qty < 0) positions.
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
    const qty = Number(pos?.qty ?? 0);
    if (Math.abs(qty) <= 1e-9) continue;
    const isShort = qty < 0;
    const posSide = isShort ? 'short' : 'long';

    const snap = snapshots.get(symbol);
    if (!snap || snap.role === 'legacy_held' || snap.tier === 'legacy') continue;

    const livePrice = snap.price;
    const prevRec = nextEntries[symbol]?.side === posSide ? nextEntries[symbol] : null;
    const entryBase = pos.avgCost > 0 ? pos.avgCost : prevRec?.entryPrice ?? livePrice;
    const openedAtMs = prevRec?.openedAtMs ?? Date.now();
    const prevExtreme =
      prevRec?.extremePrice ??
      prevRec?.peakPrice ??
      (isShort ? Math.min(entryBase, livePrice) : Math.max(entryBase, livePrice));
    const extremePrice = isShort ? Math.min(prevExtreme, livePrice) : Math.max(prevExtreme, livePrice);

    nextEntries[symbol] = {
      side: posSide,
      entryPrice: entryBase,
      extremePrice,
      peakPrice: extremePrice,
      openedAtMs,
    };

    const gainFromEntry =
      entryBase > 0 ? (isShort ? (entryBase - livePrice) / entryBase : (livePrice - entryBase) / entryBase) : 0;
    const peakGain =
      entryBase > 0
        ? isShort
          ? (entryBase - extremePrice) / entryBase
          : (extremePrice - entryBase) / entryBase
        : 0;
    const givebackFromPeak =
      extremePrice > 0
        ? isShort
          ? (extremePrice - livePrice) / extremePrice
          : (livePrice - extremePrice) / extremePrice
        : 0;

    const heldMinutes = (Date.now() - openedAtMs) / 60000;
    const sig = sigBySymbol.get(symbol);

    const hitHardStop = gainFromEntry <= config.positionHardStopFrac;
    const hitPosTrail =
      peakGain >= (config.positionTrailArmFrac ?? 0.0080) &&
      givebackFromPeak <= -(config.positionTrailGapFrac ?? 0.0035);
    const minSoftHold = config.minHoldMinutesForSoftExit ?? 15;
    const hitVwapBreak =
      heldMinutes >= minSoftHold && sig
        ? isShort
          ? sig.vwapZ >= 0.25 && !sig.bearAligned
          : sig.vwapZ <= -0.25 && !sig.bullAligned
        : false;

    if (hitHardStop || hitPosTrail || hitVwapBreak) {
      triggeredExits.add(symbol);
      nextStopped[symbol] = {
        atPrice: livePrice,
        side: posSide,
        reason: hitHardStop ? 'pos_hard_stop' : hitPosTrail ? 'pos_trail_lock' : 'vwap_trend_break',
        ts: Date.now(),
      };
      reentriesToday += 1;
    }
  }

  for (const sym of Object.keys(nextEntries)) {
    if (!positions.has(sym) || Math.abs(Number(positions.get(sym)?.qty ?? 0)) <= 1e-9) {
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
 * Mandatory 15:50 America/New_York (20:50Z) auto-flatten (10m before regular 16:00 close).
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
  const nyCutoff = 15 * 60 + 50;
  if (Number.isFinite(nyMinutesOfDay) && nyMinutesOfDay >= nyCutoff) {
    return true;
  }
  return false;
}

/**
 * Construct bidirectional (Bull Long + Bear Direct-Short / 1x Inverse) MPPM(gamma=10) signed portfolio weights:
 *   - >= 75% USD cash/collateral reserve (<= 25% gross abs stock exposure)
 *   - <= 7.5% abs weight per symbol, max 4 uncorrelated buckets
 *   - Bull ER >= 0.30, Bear ER >= 0.36, tight live NBBO spread gate, 45m exit cooldown, zero chop-flipping
 */
export function buildV4Portfolio({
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
      netWeight: 0,
      cashReserveWeight: 1.0,
      selected: [],
    };
  }

  if (minutesSinceOpen < config.openingSkipMinutes) {
    return {
      mode: 'opening_15m_skip',
      reason: `skipping_opening_noise (${minutesSinceOpen.toFixed(1)}m / ${config.openingSkipMinutes}m)`,
      targetWeights,
      grossWeight: 0,
      netWeight: 0,
      cashReserveWeight: 1.0,
      selected: [],
    };
  }

  const allowFreshEntries =
    minutesToClose > config.noNewEntriesMinutesBeforeClose &&
    (dayState.reentriesToday ?? 0) <= config.maxReentriesPerDay;

  const selected = [];
  const usedBuckets = new Set();
  const cooldownMs = config.symbolCooldownMs ?? 45 * 60 * 1000;

  for (const sig of signals) {
    if (selected.length >= config.maxConcurrentPositions) break;
    if (!sig.eligible || usedBuckets.has(sig.bucket)) continue;

    const heldQty = Number(positions.get(sig.symbol)?.qty ?? 0);
    const currentlyHeld = Math.abs(heldQty) > 1e-9;
    const heldDirection = heldQty > 1e-9 ? 'long' : heldQty < -1e-9 ? 'short' : 'flat';

    const stopRec = dayState.stoppedSymbols?.[sig.symbol];
    if (!currentlyHeld && stopRec && Date.now() - stopRec.ts < cooldownMs) continue;

    const maxSpread =
      sig.tier === 'inverse_1x'
        ? (config.maxInverseSpreadBps ?? 4.5)
        : config.maxEntrySpreadBps;
    const spreadOk =
      currentlyHeld ||
      (sig.spreadBps !== null && sig.spreadBps <= maxSpread);
    if (!spreadOk) continue;

    let chosenDirection = sig.direction ?? (sig.score > 0 ? 'long' : 'flat');

    if (currentlyHeld) {
      // Never flip an open position directly without closing to flat & serving the 45-minute cooldown!
      const openedAtMs = dayState.positionEntries?.[sig.symbol]?.openedAtMs ?? 0;
      const heldMin = openedAtMs > 0 ? (Date.now() - openedAtMs) / 60000 : 99;
      const minSoftHold = config.minHoldMinutesForSoftExit ?? 15;
      if (heldDirection === 'long') {
        if (heldMin >= minSoftHold && sig.vwapZ < -0.22) continue;
        chosenDirection = 'long';
      } else if (heldDirection === 'short') {
        if (heldMin >= minSoftHold && sig.vwapZ > 0.22) continue;
        chosenDirection = 'short';
      }
    } else {
      if (!allowFreshEntries) continue;
      if (chosenDirection !== 'long' && chosenDirection !== 'short') continue;
      if (chosenDirection === 'short') {
        const snap = snapshots.get(sig.symbol);
        if (sig.shortable === false || snap?.shortable === false) continue;
      }
      const reqEr =
        chosenDirection === 'short' || sig.tier === 'inverse_1x'
          ? (config.minBearKaufmanEr ?? 0.36)
          : config.minKaufmanEr;
      if (sig.kaufmanEr < reqEr || sig.score < config.minSignalScore) continue;
    }

    usedBuckets.add(sig.bucket);
    selected.push({ ...sig, direction: chosenDirection, currentlyHeld });
  }

  if (!selected.length) {
    return {
      mode: 'standby_cash',
      reason: 'awaiting_bidirectional_vwap_er_alignment',
      targetWeights,
      grossWeight: 0,
      netWeight: 0,
      cashReserveWeight: 1.0,
      selected: [],
    };
  }

  const rawScores = selected.map((s) => {
    const invVol = clamp(0.16 / Math.max(0.09, s.annVol), 0.65, 1.35);
    return Math.max(0.35, s.score) * invVol;
  });
  const scoreSum = rawScores.reduce((a, b) => a + b, 0);
  const bucketGrossCap = Math.min(maxGrossAllowed, selected.length * config.maxSinglePositionWeight);

  let grossWeight = 0;
  let netWeight = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    const snap = snapshots.get(item.symbol);
    const symCap = Math.min(config.maxSinglePositionWeight, snap?.maxWeight ?? config.maxSinglePositionWeight);
    const rawW = scoreSum > 0 ? (bucketGrossCap * rawScores[i]) / scoreSum : 0;
    const capped = Math.min(symCap, rawW, Math.max(0, maxGrossAllowed - grossWeight));
    const absW = Math.floor(Math.max(0, capped) * 10000 + 1e-9) / 10000;
    if (absW >= 0.02) {
      const signedW = item.direction === 'short' ? -absW : absW;
      targetWeights.set(item.symbol, signedW);
      grossWeight += absW;
      netWeight += signedW;
    }
  }

  const roundedGross = Math.min(0.25, Math.round(grossWeight * 10000) / 10000);
  const roundedNet = Math.round(netWeight * 10000) / 10000;
  const desc = selected
    .filter((s) => targetWeights.has(s.symbol))
    .map((s) => `${s.direction === 'short' ? '-' : '+'}${s.symbol}`)
    .join(',');

  return {
    mode: 'active_bidirectional_1x',
    reason: `aligned_1x (${desc})`,
    targetWeights,
    grossWeight: roundedGross,
    netWeight: roundedNet,
    cashReserveWeight: Math.round(Math.max(0.75, 1 - roundedGross) * 10000) / 10000,
    selected,
  };
}

export const buildV3Portfolio = buildV4Portfolio;
