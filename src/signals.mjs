// Intraday Opening-Range Breakout (ORB) + Session VWAP + Multi-Horizon Momentum Engine (Node 22+).
// Evaluates symmetric Bull (+2x/+3x) and Bear (-2x/-3x) leveraged ETF pairs across orthogonal
// NYSE index, semiconductor, mega-cap, and 24/7 BTC-lead drivers for daily-split MPPM(gamma=10).

import { LEVERED_PAIRS } from './feeds.mjs';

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

function ema(values, span) {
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
  const ccVol = recent20.length >= 5 ? stdSample(recent20) * Math.sqrt(252) : 0.22;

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
  return clamp(0.25 * ccVol + 0.45 * yzVol + 0.30 * intraVol, 0.08, 2.20);
}

/** Standard Wilder smoothed 14-period RSI. */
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

/** Extract current NYSE regular session bars from 1m or 5m series (session gap > 6 hours). */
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

/** Compute session VWAP and volatility-normalized VWAP distance z-score. */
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
  const denom = Math.max(0.0025, dailyVol * 0.55);
  const vwapZ = clamp((livePrice - vwap) / (vwap * denom), -4.0, 4.0);
  return { vwap, vwapZ, sessionBars: sessionBars.length };
}

/**
 * Build or update the 12-minute Opening Range (09:30–09:42 EST / first 12 1m bars or 3 5m bars).
 * Persists cleanly across mid-session restarts via `savedOpeningRanges`.
 */
export function computeOpeningRange(symbol, snap, savedOpeningRanges = {}, openingMinutes = 12) {
  const session1m = extractCurrentSessionBars(snap.minuteBars);
  const session5m = extractCurrentSessionBars(snap.intradayBars);

  let orBars = [];
  let ready = false;
  if (session1m.length >= 3) {
    const t0 = session1m[0].ts;
    orBars = session1m.filter((b) => b.ts - t0 < openingMinutes * 60);
    const elapsedMin = (session1m.at(-1).ts - t0) / 60 + 1;
    ready = elapsedMin >= openingMinutes;
  } else if (session5m.length >= 1) {
    const needed5m = Math.max(2, Math.ceil(openingMinutes / 5));
    orBars = session5m.slice(0, needed5m);
    ready = session5m.length >= needed5m;
  }

  const prevSaved = savedOpeningRanges?.[symbol];
  if (!orBars.length && prevSaved?.high > 0 && prevSaved?.low > 0) {
    return prevSaved;
  }
  if (!orBars.length) {
    return {
      high: snap.price,
      low: snap.price,
      mid: snap.price,
      widthPct: 0,
      ready: false,
    };
  }

  const high = Math.max(...orBars.map((b) => b.high));
  const low = Math.min(...orBars.map((b) => b.low));
  const mid = 0.5 * (high + low);
  const widthPct = mid > 0 ? (high - low) / mid : 0;

  // Once Opening Range is locked after 12 minutes, freeze high/low for the rest of the day
  if (prevSaved?.ready && prevSaved.high > 0 && prevSaved.low > 0) {
    return prevSaved;
  }

  return { high, low, mid, widthPct, ready };
}

function shortMomentumStats(sessionBars, livePrice, dailyVol) {
  if (sessionBars.length < 3) {
    return { ret15mZ: 0, emaSlopeZ: 0 };
  }
  const closes = [...sessionBars.map((b) => b.close), livePrice];
  const lookbackIdx = Math.max(0, closes.length - 1 - Math.min(15, Math.max(3, Math.floor(closes.length / 3))));
  const anchor = closes[lookbackIdx];
  const ret = anchor > 0 ? Math.log(livePrice / anchor) : 0;
  const scale = Math.max(0.002, dailyVol * 0.35);
  const ret15mZ = clamp(ret / scale, -3.0, 3.0);

  const fast = ema(closes.slice(-18), 5);
  const slow = ema(closes.slice(-30), 14);
  const emaSlopeZ = slow > 0 ? clamp(Math.log(fast / slow) / scale, -2.5, 2.5) : 0;
  return { ret15mZ, emaSlopeZ };
}

/**
 * Evaluate symmetric Bull/Bear intraday breakout & VWAP signals across all LEVERED_PAIRS.
 */
export function evaluateLeveredPairSignals(snapshots, savedOpeningRanges = {}, openingMinutes = 12) {
  const nextOpeningRanges = { ...savedOpeningRanges };
  const pairSignals = [];

  // Broad tape directional breadth across QQQ, SPY, SOXX, IWM
  let tapeBullVotes = 0;
  let tapeBearVotes = 0;
  let tapeCount = 0;

  for (const sym of ['SPY', 'QQQ', 'SOXX', 'IWM']) {
    const snap = snapshots.get(sym);
    if (!snap) continue;
    const annVol = computeBlendedAnnualVol(snap.dailyBars, snap.intradayBars);
    const session = extractCurrentSessionBars(snap.minuteBars?.length >= 4 ? snap.minuteBars : snap.intradayBars);
    const { vwapZ } = computeSessionVwap(session, snap.price, annVol / Math.sqrt(252));
    const dayRet = snap.prevClose > 0 ? (snap.price - snap.prevClose) / snap.prevClose : 0;
    if (vwapZ > 0.10 && dayRet > 0.0005) tapeBullVotes += 1;
    if (vwapZ < -0.10 && dayRet < -0.0005) tapeBearVotes += 1;
    tapeCount += 1;
  }

  const tapeBias =
    tapeCount > 0 ? (tapeBullVotes - tapeBearVotes) / tapeCount : 0;

  // Optional 24/7 BTC-USD lead momentum for BITX / MSTU / MSTZ
  let btcLeadZ = 0;
  const btcSnap = snapshots.get('BTC-USD');
  if (btcSnap && btcSnap.intradayBars.length >= 12) {
    const pNow = btcSnap.price;
    const p1h = btcSnap.intradayBars.at(-12)?.close ?? pNow;
    const p4h = btcSnap.intradayBars.at(-48)?.close ?? p1h;
    const r1h = p1h > 0 ? Math.log(pNow / p1h) : 0;
    const r4h = p4h > 0 ? Math.log(pNow / p4h) : 0;
    btcLeadZ = clamp((0.65 * r1h + 0.35 * r4h) / 0.008, -2.5, 2.5);
  }

  for (const pair of LEVERED_PAIRS) {
    const driverSnap = snapshots.get(pair.driver);
    if (!driverSnap) continue;

    const driverAnnVol = computeBlendedAnnualVol(driverSnap.dailyBars, driverSnap.intradayBars);
    const driverDailyVol = driverAnnVol / Math.sqrt(252);
    const sessionBars = extractCurrentSessionBars(
      driverSnap.minuteBars?.length >= 4 ? driverSnap.minuteBars : driverSnap.intradayBars,
    );
    const orState = computeOpeningRange(pair.driver, driverSnap, nextOpeningRanges, openingMinutes);
    nextOpeningRanges[pair.driver] = orState;

    const { vwap, vwapZ } = computeSessionVwap(sessionBars, driverSnap.price, driverDailyVol);
    const { ret15mZ, emaSlopeZ } = shortMomentumStats(sessionBars, driverSnap.price, driverDailyVol);
    const rsi14 = computeWilderRsi(
      sessionBars.length >= 16 ? sessionBars : driverSnap.intradayBars,
      14,
    );

    // Multi-day backdrop z-score (5d + EMA-8/21)
    const dailyCloses = [...driverSnap.dailyBars.slice(-22).map((b) => b.close), driverSnap.price];
    const ema8 = ema(dailyCloses, 8);
    const ema21 = ema(dailyCloses, 21);
    const multiDayTrendZ =
      ema21 > 0
        ? clamp(Math.log(ema8 / ema21) / Math.max(0.008, driverDailyVol * 2.5), -2.0, 2.0)
        : 0;

    // Opening-range breakout score: > orHigh => strong +ORB, < orLow => strong -ORB
    const orHalfSpan = Math.max(driverSnap.price * 0.0015, 0.5 * (orState.high - orState.low));
    const orBreakZ = clamp((driverSnap.price - orState.mid) / orHalfSpan, -3.5, 3.5);
    const brokeAboveOr = driverSnap.price > orState.high * 1.0003;
    const brokeBelowOr = driverSnap.price < orState.low * 0.9997;

    // Score Bull side
    let bullScore = 0;
    if (vwapZ > 0.12 && ret15mZ > 0 && emaSlopeZ >= -0.05 && rsi14 <= 85) {
      bullScore =
        (brokeAboveOr ? 0.55 : orBreakZ > 0.45 ? 0.25 : 0) +
        0.28 * clamp(vwapZ, 0, 2.2) +
        0.22 * clamp(ret15mZ, 0, 2.2) +
        0.18 * clamp(emaSlopeZ, 0, 2.0) +
        0.14 * clamp(multiDayTrendZ, -0.5, 1.5) +
        0.15 * Math.max(0, tapeBias);
      if (pair.leadSymbol === 'BTC-USD') {
        bullScore += 0.22 * clamp(btcLeadZ, -1.0, 2.0);
      }
    }

    // Score Bear side (symmetric breakdown below Opening Range & below Session VWAP)
    let bearScore = 0;
    if (vwapZ < -0.12 && ret15mZ < 0 && emaSlopeZ <= 0.05 && rsi14 >= 15) {
      bearScore =
        (brokeBelowOr ? 0.55 : orBreakZ < -0.45 ? 0.25 : 0) +
        0.28 * clamp(-vwapZ, 0, 2.2) +
        0.22 * clamp(-ret15mZ, 0, 2.2) +
        0.18 * clamp(-emaSlopeZ, 0, 2.0) +
        0.14 * clamp(-multiDayTrendZ, -0.5, 1.5) +
        0.15 * Math.max(0, -tapeBias);
      if (pair.leadSymbol === 'BTC-USD') {
        bearScore += 0.22 * clamp(-btcLeadZ, -1.0, 2.0);
      }
    }

    // Pick stronger directional expression (Bull vs Bear) if above conviction floor
    let chosenLeg = null;
    let conviction = 0;
    let direction = 'flat';
    if (bullScore >= bearScore && bullScore > 0) {
      // Prefer tighter-spread leg between primary bull & altBull when both exist
      let legMeta = pair.bull;
      const bullSnap = snapshots.get(pair.bull.symbol);
      const altSnap = pair.altBull ? snapshots.get(pair.altBull.symbol) : null;
      if (
        altSnap &&
        !altSnap.halted &&
        (!bullSnap || bullSnap.halted || altSnap.spreadBps + 4 < bullSnap.spreadBps)
      ) {
        legMeta = pair.altBull;
      }
      chosenLeg = legMeta;
      conviction = bullScore;
      direction = 'bull';
    } else if (bearScore > bullScore && bearScore > 0) {
      let legMeta = pair.bear;
      const bearSnap = snapshots.get(pair.bear.symbol);
      const altBearSnap = pair.altBear ? snapshots.get(pair.altBear.symbol) : null;
      if (
        altBearSnap &&
        !altBearSnap.halted &&
        (!bearSnap || bearSnap.halted || altBearSnap.spreadBps + 4 < bearSnap.spreadBps)
      ) {
        legMeta = pair.altBear;
      }
      chosenLeg = legMeta;
      conviction = bearScore;
      direction = 'bear';
    }

    const tradeSnap = chosenLeg ? snapshots.get(chosenLeg.symbol) : null;
    const tradeSession = tradeSnap
      ? extractCurrentSessionBars(
          tradeSnap.minuteBars?.length >= 4 ? tradeSnap.minuteBars : tradeSnap.intradayBars,
        )
      : [];
    const tradeVwapObj = tradeSnap
      ? computeSessionVwap(tradeSession, tradeSnap.price, driverDailyVol * Math.abs(chosenLeg.leverage))
      : { vwap: 0, vwapZ: 0 };

    // Confirm the tradeable levered ETF itself is not trading below its own session VWAP
    if (tradeSnap && tradeVwapObj.vwapZ < -0.20) {
      conviction *= 0.55;
    }

    pairSignals.push({
      pairId: pair.id,
      driver: pair.driver,
      driverPrice: driverSnap.price,
      driverVwap: vwap,
      driverVwapZ: vwapZ,
      driverRsi14: rsi14,
      driverDailyVol,
      orReady: orState.ready,
      brokeAboveOr,
      brokeBelowOr,
      direction,
      conviction,
      bullScore,
      bearScore,
      chosenSymbol: chosenLeg?.symbol ?? null,
      chosenLeverage: chosenLeg?.leverage ?? 0,
      chosenMaxWeight: chosenLeg?.maxWeight ?? 0,
      tradePrice: tradeSnap?.price ?? null,
      tradeVwap: tradeVwapObj.vwap,
      tradeVwapZ: tradeVwapObj.vwapZ,
      tradeSpreadBps: tradeSnap?.spreadBps ?? null,
      eligible: Boolean(
        tradeSnap &&
          !driverSnap.halted &&
          !tradeSnap.halted &&
          !tradeSnap.divExToday &&
          tradeSnap.sourceDiscrepancy <= 0.015,
      ),
    });
  }

  pairSignals.sort((a, b) => b.conviction - a.conviction);

  return {
    tapeBias,
    btcLeadZ,
    openingRanges: nextOpeningRanges,
    pairSignals,
  };
}
