// Northbridge Equity Desk v4.0 — Bidirectional (Bull + Bear) 1x US Mega-Cap & Index VWAP + Kaufman ER Signal Engine.
// Computes Session VWAP alignment, 5m & 15m EMA bull/bear alignment, Kaufman trend efficiency (Bull ER >= 0.30, Bear ER >= 0.36),
// Yang-Zhang OHLC + 5m blended volatility, direct 1x shorting scores on easy-to-borrow mega-caps/indices, and SH/PSQ gating.

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdSample(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const sumSq = arr.reduce((acc, x) => acc + (x - m) ** 2, 0);
  return Math.sqrt(sumSq / (arr.length - 1));
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function ema(values, span) {
  if (!values.length) return 0;
  const alpha = 2 / (span + 1);
  let cur = values[0];
  for (let i = 1; i < values.length; i++) {
    cur = alpha * values[i] + (1 - alpha) * cur;
  }
  return cur;
}

export function computeLogReturns(bars) {
  const rets = [];
  for (let i = 1; i < bars.length; i++) {
    const p0 = bars[i - 1].close;
    const p1 = bars[i].close;
    if (p0 > 0 && p1 > 0) rets.push(Math.log(p1 / p0));
  }
  return rets;
}

/** Yang-Zhang (2000) OHLC + 5-minute intraday blended annualized volatility. */
export function computeBlendedAnnualVol(dailyBars, intradayBars) {
  const dailyRets = computeLogReturns(dailyBars);
  const recent20 = dailyRets.slice(-20);
  const ccVol = recent20.length >= 5 ? stdSample(recent20) * Math.sqrt(252) : 0.16;

  const slice = dailyBars.slice(-21).filter((b) => b.open > 0 && b.high >= b.low && b.low > 0 && b.close > 0);
  let yzVol = ccVol;
  if (slice.length >= 7) {
    const overnight = [];
    const openToClose = [];
    let rsSum = 0;
    for (let i = 1; i < slice.length; i++) {
      const prevC = slice[i - 1].close;
      const { open: o, high: h, low: l, close: c } = slice[i];
      overnight.push(Math.log(o / prevC));
      openToClose.push(Math.log(c / o));
      rsSum += Math.log(h / c) * Math.log(h / o) + Math.log(l / c) * Math.log(l / o);
    }
    const n = overnight.length;
    const k = 0.34 / (1.34 + (n + 1) / (n - 1));
    const yzDailyVar = Math.max(
      0,
      stdSample(overnight) ** 2 + k * stdSample(openToClose) ** 2 + (1 - k) * (rsSum / n),
    );
    yzVol = Math.sqrt(252 * yzDailyVar);
  }

  const intraRets = computeLogReturns(intradayBars.slice(-156));
  const intraVol = intraRets.length >= 16 ? stdSample(intraRets) * Math.sqrt(252 * 78) : ccVol;
  return clamp(0.25 * ccVol + 0.45 * yzVol + 0.30 * intraVol, 0.06, 0.95);
}

/**
 * Kaufman (1995) Trend Efficiency Ratio: ER = |P_t - P_{t-k}| / sum_{i=1..k} |P_i - P_{i-1}| in [0, 1].
 * Distinguishes smooth directional intraday trends (ER >= 0.28) from high-churn mean-reverting chop.
 */
export function computeKaufmanEr(closes, lookback = 12) {
  if (!closes || closes.length < 4) return 0;
  const k = Math.min(lookback, closes.length - 1);
  const startIdx = closes.length - 1 - k;
  const netMove = Math.abs(closes[closes.length - 1] - closes[startIdx]);
  let pathLen = 0;
  for (let i = startIdx + 1; i < closes.length; i++) {
    pathLen += Math.abs(closes[i] - closes[i - 1]);
  }
  if (pathLen <= 1e-12) return 0;
  return clamp(netMove / pathLen, 0, 1);
}

export function computeWilderRsi(bars, period = 14) {
  if (bars.length <= period) return 50;
  let avgGain = 0;
  let avgLoss = 0;
  const start = Math.max(1, bars.length - period * 3);
  let seeded = false;
  let count = 0;

  for (let i = start; i < bars.length; i++) {
    const diff = bars[i].close - bars[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (!seeded) {
      avgGain += gain;
      avgLoss += loss;
      count += 1;
      if (count === period) {
        avgGain /= period;
        avgLoss /= period;
        seeded = true;
      }
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
  }
  if (!seeded) return 50;
  if (avgLoss <= 1e-12) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

export function extractCurrentSessionBars(bars) {
  if (!bars?.length) return [];
  let sessionStart = 0;
  for (let i = bars.length - 1; i >= 1; i--) {
    if (bars[i].ts - bars[i - 1].ts > 6 * 3600) {
      sessionStart = i;
      break;
    }
  }
  return bars.slice(sessionStart);
}

export function computeSessionVwap(sessionBars, livePrice, dailyVol) {
  if (!sessionBars.length) {
    return { vwap: livePrice, vwapZ: 0, sessionBars: 0 };
  }
  let pv = 0;
  let volSum = 0;
  for (const b of sessionBars) {
    const typ = (b.high + b.low + b.close) / 3;
    const w = b.volume > 0 ? b.volume : 1;
    pv += typ * w;
    volSum += w;
  }
  const vwap = volSum > 0 ? pv / volSum : livePrice;
  const denom = Math.max(0.0020, dailyVol * 0.55);
  const vwapZ = clamp((livePrice - vwap) / (vwap * denom), -4.0, 4.0);
  return { vwap, vwapZ, sessionBars: sessionBars.length };
}

/** Compute 5m and 15m multi-timeframe EMA alignment on intraday closes. */
export function computeIntradayEmaAlignment(snap) {
  const session5m = extractCurrentSessionBars(snap.intradayBars);
  const closes5m = [...(session5m.length >= 4 ? session5m : snap.intradayBars.slice(-24)).map((b) => b.close), snap.price];
  // 3 bars of 5m = 15m fast cadence; 9 bars of 5m = 45m slow cadence
  const emaFast5m = ema(closes5m.slice(-12), 3);
  const emaSlow15m = ema(closes5m.slice(-24), 9);

  const session1m = extractCurrentSessionBars(snap.minuteBars);
  const erCloses =
    session5m.length >= 7
      ? [...session5m.map((b) => b.close), snap.price]
      : session1m.length >= 13
        ? [...session1m.map((b) => b.close), snap.price]
        : closes5m;
  const kaufmanEr = computeKaufmanEr(erCloses, Math.min(12, Math.max(6, erCloses.length - 1)));

  const bullAligned = snap.price > emaFast5m && emaFast5m >= emaSlow15m * 1.0001;
  const bearAligned = snap.price < emaFast5m && emaFast5m <= emaSlow15m * 0.9999;
  const emaSpreadPct = emaSlow15m > 0 ? (emaFast5m - emaSlow15m) / emaSlow15m : 0;

  // Require positive 15-minute price displacement to filter flat sideways micro-oscillations
  const anchor15m = closes5m.length >= 4 ? closes5m[closes5m.length - 4] : closes5m[0];
  const ret15m = anchor15m > 0 ? (snap.price - anchor15m) / anchor15m : 0;

  return {
    emaFast5m,
    emaSlow15m,
    emaSpreadPct,
    ret15m,
    bullAligned,
    bearAligned,
    kaufmanEr,
  };
}

/** Detect broad NYSE intraday regime across SPY & QQQ to calibrate bull vs bear conviction gates. */
export function detectIntradayRegime(snapshots, minEr = 0.30) {
  const indexStats = [];
  for (const sym of ['SPY', 'QQQ']) {
    const snap = snapshots.get(sym);
    if (!snap) continue;
    const annVol = computeBlendedAnnualVol(snap.dailyBars, snap.intradayBars);
    const dailyVol = annVol / Math.sqrt(252);
    const sessionBars = extractCurrentSessionBars(
      snap.minuteBars?.length >= 6 ? snap.minuteBars : snap.intradayBars,
    );
    const { vwap, vwapZ } = computeSessionVwap(sessionBars, snap.price, dailyVol);
    const emaObj = computeIntradayEmaAlignment(snap);
    indexStats.push({ sym, price: snap.price, vwap, vwapZ, ...emaObj });
  }

  const allBear =
    indexStats.length === 2 &&
    indexStats.every((s) => s.vwapZ <= -0.16 && s.bearAligned) &&
    indexStats.some((s) => s.kaufmanEr >= Math.max(0.32, minEr));
  const allBull =
    indexStats.length === 2 &&
    indexStats.every((s) => s.vwapZ >= 0.12 && s.bullAligned) &&
    indexStats.some((s) => s.kaufmanEr >= minEr);

  const regime = allBear ? 'clean_bear' : allBull ? 'clean_bull' : 'selective';
  return {
    regime,
    isCleanBear: allBear,
    isCleanBull: allBull,
    indexStats,
  };
}

/**
 * Evaluate bidirectional (Bull Long + Bear Direct-Short / 1x Inverse) VWAP + 5m/15m EMA + Kaufman ER signals.
 *   - Bull entries require: vwapZ in [0.14, 2.55], bullAligned, ret15m > +0.0004, ER >= minBullEr (0.30; 0.42 counter-trend).
 *   - Bear entries require:
 *       (a) Direct short on shortable 1x mega-cap/index: vwapZ in [-2.75, -0.18], bearAligned, ret15m < -0.0005, ER >= minBearEr (0.36);
 *       (b) Long 1x inverse ETF (SH/PSQ): driver index vwapZ <= -0.18 & bearAligned, ER >= minBearEr (0.36).
 */
export function evaluateV4Signals(snapshots, minBullEr = 0.30, minBearEr = 0.36) {
  const marketRegime = detectIntradayRegime(snapshots, minBullEr);
  const signals = [];

  for (const [symbol, snap] of snapshots.entries()) {
    if (snap.role === 'legacy_held' || snap.tier === 'legacy') continue;

    const annVol = computeBlendedAnnualVol(snap.dailyBars, snap.intradayBars);
    const dailyVol = annVol / Math.sqrt(252);
    const sessionBars = extractCurrentSessionBars(
      snap.minuteBars?.length >= 6 ? snap.minuteBars : snap.intradayBars,
    );
    const { vwap, vwapZ } = computeSessionVwap(sessionBars, snap.price, dailyVol);
    const { emaFast5m, emaSlow15m, emaSpreadPct, ret15m, bullAligned, bearAligned, kaufmanEr } =
      computeIntradayEmaAlignment(snap);
    const rsi14 = computeWilderRsi(
      sessionBars.length >= 16 ? sessionBars : snap.intradayBars,
      14,
    );

    const dailyCloses = [...snap.dailyBars.slice(-22).map((b) => b.close), snap.price];
    const dEma10 = ema(dailyCloses, 10);
    const dEma20 = ema(dailyCloses, 20);
    const multiDayUp = dEma20 > 0 ? snap.price >= dEma20 * 0.992 && dEma10 >= dEma20 * 0.995 : true;
    const multiDayDown = dEma10 > 0 ? snap.price <= dEma10 * 1.004 : false;

    const spreadPenalty = snap.spreadBps !== null && snap.spreadBps > 2.2 ? 0.06 : 0.0;
    let direction = 'flat';
    let score = 0;
    let regimePermitted = true;
    let effectiveEr = kaufmanEr;

    if (snap.tier === 'inverse_1x') {
      const drvSnap = snap.driver ? snapshots.get(snap.driver) : null;
      let driverBearOk = marketRegime.isCleanBear;
      if (drvSnap) {
        const drvVol = computeBlendedAnnualVol(drvSnap.dailyBars, drvSnap.intradayBars) / Math.sqrt(252);
        const drvSession = extractCurrentSessionBars(
          drvSnap.minuteBars?.length >= 6 ? drvSnap.minuteBars : drvSnap.intradayBars,
        );
        const drvVwap = computeSessionVwap(drvSession, drvSnap.price, drvVol);
        const drvEma = computeIntradayEmaAlignment(drvSnap);
        effectiveEr = Math.max(kaufmanEr, drvEma.kaufmanEr);
        driverBearOk = drvVwap.vwapZ <= -0.18 && drvEma.bearAligned && effectiveEr >= minBearEr;
      }
      regimePermitted = !marketRegime.isCleanBull && driverBearOk;
      const vwapAligned = snap.price > vwap && vwapZ >= 0.14 && vwapZ <= 3.50;
      const driftOk = ret15m > 0.0003;
      const rsiOk = rsi14 >= 48;
      if (regimePermitted && vwapAligned && bullAligned && driftOk && effectiveEr >= minBearEr && rsiOk) {
        const erTerm = 0.44 * clamp((effectiveEr - minBearEr) / (0.78 - minBearEr), 0, 1.2) + 0.24;
        const vwapTerm = 0.22 * clamp(vwapZ, 0.1, 1.6);
        const slopeTerm = 0.20 * clamp(emaSpreadPct / Math.max(0.0015, dailyVol * 0.4), 0, 1.8);
        const lowVolBonus = 0.12 * clamp(0.22 / Math.max(0.10, annVol), 0.5, 1.35);
        direction = 'long';
        score = Math.max(0, erTerm + vwapTerm + slopeTerm + lowVolBonus - spreadPenalty);
      }
    } else {
      // 1. Evaluate Bullish 1x Long candidate
      const reqBullEr = marketRegime.isCleanBear ? Math.max(0.42, minBullEr + 0.12) : minBullEr;
      const reqBullVwapZ = marketRegime.isCleanBear ? 0.24 : 0.14;
      const bullPermitted = snap.tier === 'index' ? !marketRegime.isCleanBear : true;
      const bullVwapOk = snap.price > vwap && vwapZ >= reqBullVwapZ && vwapZ <= 2.55;
      const bullDriftOk = ret15m > 0.0004;
      const bullRsiOk = rsi14 >= 46 && rsi14 <= 88;

      let longScore = 0;
      if (bullPermitted && bullVwapOk && bullAligned && bullDriftOk && effectiveEr >= reqBullEr && bullRsiOk) {
        const erTerm = 0.45 * clamp((effectiveEr - reqBullEr) / (0.76 - reqBullEr), 0, 1.2) + 0.25;
        const vwapTerm = 0.24 * clamp(vwapZ, 0.1, 1.65);
        const slopeTerm = 0.22 * clamp(emaSpreadPct / Math.max(0.0015, dailyVol * 0.4), 0, 1.8);
        const dailyBonus = multiDayUp ? 0.11 : 0.0;
        const lowVolBonus = 0.14 * clamp(0.22 / Math.max(0.10, annVol), 0.5, 1.4);
        const overboughtTaper = vwapZ > 1.65 && rsi14 > 78 ? 0.82 : 1.0;
        longScore = Math.max(0, (erTerm + vwapTerm + slopeTerm + dailyBonus + lowVolBonus) * overboughtTaper - spreadPenalty);
      }

      // 2. Evaluate Bearish 1x Direct-Short candidate (only on verified shortable symbols with ER >= minBearEr)
      const reqBearEr = marketRegime.isCleanBull ? Math.max(0.48, minBearEr + 0.12) : minBearEr;
      const reqBearVwapZ = marketRegime.isCleanBull ? -0.45 : -0.18;
      const bearPermitted = Boolean(snap.shortable) && (snap.tier === 'index' ? !marketRegime.isCleanBull : true);
      const bearVwapOk = snap.price < vwap && vwapZ <= reqBearVwapZ && vwapZ >= -2.75;
      const bearDriftOk = ret15m < -0.0005;
      const bearRsiOk = rsi14 <= 54 && rsi14 >= 14;

      let shortScore = 0;
      if (bearPermitted && bearVwapOk && bearAligned && bearDriftOk && effectiveEr >= reqBearEr && bearRsiOk) {
        const erTerm = 0.45 * clamp((effectiveEr - reqBearEr) / (0.78 - reqBearEr), 0, 1.2) + 0.26;
        const vwapTerm = 0.24 * clamp(Math.abs(vwapZ), 0.15, 1.65);
        const slopeTerm = 0.22 * clamp(Math.abs(emaSpreadPct) / Math.max(0.0015, dailyVol * 0.4), 0, 1.8);
        const dailyBonus = multiDayDown ? 0.11 : 0.0;
        const lowVolBonus = 0.14 * clamp(0.24 / Math.max(0.10, annVol), 0.5, 1.4);
        const oversoldTaper = vwapZ < -1.75 && rsi14 < 24 ? 0.80 : 1.0;
        shortScore = Math.max(
          0,
          (erTerm + vwapTerm + slopeTerm + dailyBonus + lowVolBonus) * oversoldTaper - spreadPenalty,
        );
      }

      if (longScore > 0 && longScore >= shortScore) {
        direction = 'long';
        score = longScore;
        regimePermitted = bullPermitted;
      } else if (shortScore > 0) {
        direction = 'short';
        score = shortScore;
        regimePermitted = bearPermitted;
      }
    }

    signals.push({
      symbol,
      tier: snap.tier,
      bucket: snap.bucket,
      shortable: Boolean(snap.shortable),
      direction,
      price: snap.price,
      vwap,
      vwapZ,
      emaFast5m,
      emaSlow15m,
      ret15m,
      bullAligned,
      bearAligned,
      kaufmanEr: effectiveEr,
      rsi14,
      annVol,
      dailyVol,
      spreadBps: snap.spreadBps,
      score,
      regimePermitted,
      eligible: Boolean(
        !snap.halted &&
          !snap.divExToday &&
          snap.sourceDiscrepancy <= 0.008 &&
          regimePermitted,
      ),
    });
  }

  signals.sort((a, b) => b.score - a.score);

  return {
    regime: marketRegime,
    signals,
  };
}

export const evaluateV3Signals = evaluateV4Signals;
