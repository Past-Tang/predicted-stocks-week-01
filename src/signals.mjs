// Multi-horizon US equity alpha & market regime signal engine (Node 22+, stdlib only).
// Combines 5d/10d/20d volatility-normalized momentum, intraday session VWAP pullback timing,
// Wilder RSI-14 mean-reversion, and cross-sectional sector breadth for MPPM(gamma=10).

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
    if (p0 > 0 && p1 > 0) {
      rets.push(Math.log(p1 / p0));
    }
  }
  return rets;
}

/**
 * Yang-Zhang (2000) drift-independent overnight + Rogers-Satchell OHLC volatility estimator,
 * blended with 5-minute realized intraday volatility for immediate regime responsiveness.
 */
export function computeBlendedAnnualVol(dailyBars, intradayBars, tier = 'equity') {
  const dailyRets = computeLogReturns(dailyBars);
  const recent20 = dailyRets.slice(-20);
  const ccVol = recent20.length >= 5 ? stdSample(recent20) * Math.sqrt(252) : 0.16;

  // Yang-Zhang OHLC estimator over last 21 daily bars (20 transitions)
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
    const varOvernight = stdSample(overnight) ** 2;
    const varOpenClose = stdSample(openToClose) ** 2;
    const varRs = rsSum / n;
    const yzDailyVar = Math.max(0, varOvernight + k * varOpenClose + (1 - k) * varRs);
    yzVol = Math.sqrt(252 * yzDailyVar);
  }

  // 5-minute intraday realized volatility (~78 bars per 6.5h regular NYSE session)
  const intraRets = computeLogReturns(intradayBars.slice(-156));
  const intraVol = intraRets.length >= 16 ? stdSample(intraRets) * Math.sqrt(252 * 78) : ccVol;

  const blended = 0.30 * ccVol + 0.45 * yzVol + 0.25 * intraVol;
  if (tier === 'reserve') {
    return clamp(blended, 0.0020, 0.020);
  }
  return clamp(blended, 0.055, 0.85);
}

/** Standard Wilder smoothed 14-period RSI on intraday closes. */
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
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** Extract current NYSE session bars and compute session VWAP + deviation z-score. */
export function computeSessionVwap(intradayBars, livePrice, dailyVol) {
  if (!intradayBars.length) {
    return { vwap: livePrice, vwapZ: 0, sessionBars: 0 };
  }
  // Find latest session boundary (gap > 6 hours between 5-minute bars)
  let sessionStart = 0;
  for (let i = intradayBars.length - 1; i >= 1; i--) {
    if (intradayBars[i].ts - intradayBars[i - 1].ts > 6 * 3600) {
      sessionStart = i;
      break;
    }
  }
  const session = intradayBars.slice(sessionStart);
  let pv = 0;
  let volSum = 0;
  for (const b of session) {
    const typ = (b.high + b.low + b.close) / 3;
    const w = b.volume > 0 ? b.volume : 1;
    pv += typ * w;
    volSum += w;
  }
  const vwap = volSum > 0 ? pv / volSum : livePrice;
  const denom = Math.max(0.002, dailyVol * 0.65);
  const vwapZ = clamp((livePrice - vwap) / (vwap * denom), -3.5, 3.5);
  return { vwap, vwapZ, sessionBars: session.length };
}

function horizonZ(dailyBars, livePrice, lookback, dailyVol) {
  if (dailyBars.length <= lookback) return 0;
  const anchor = dailyBars[dailyBars.length - 1 - lookback]?.close;
  if (!(anchor > 0) || !(livePrice > 0)) return 0;
  const logRet = Math.log(livePrice / anchor);
  return clamp(logRet / (Math.max(0.003, dailyVol) * Math.sqrt(lookback)), -3.0, 3.0);
}

/** Detect broad NYSE equity regime via EMA-10 / EMA-20 smoothed breadth & SPY vol ratio. */
export function detectMarketRegime(snapshots) {
  const breadthSyms = ['SPY', 'QQQ', 'USMV', 'SPLV', 'QUAL', 'XLK', 'XLF', 'XLV', 'XLP'];
  let breadthPoints = 0;
  let totalCount = 0;
  for (const sym of breadthSyms) {
    const snap = snapshots.get(sym);
    if (!snap || snap.dailyBars.length < 20) continue;
    const closes = [...snap.dailyBars.slice(-25).map((b) => b.close), snap.price];
    const ema10 = ema(closes, 10);
    const ema20 = ema(closes, 20);
    if (snap.price >= ema10) breadthPoints += 0.5;
    if (snap.price >= ema20) breadthPoints += 0.5;
    totalCount += 1;
  }
  const breadth = totalCount > 0 ? breadthPoints / totalCount : 0.5;

  const spy = snapshots.get('SPY');
  let volStress = 1.0;
  let spyAboveEma20 = true;
  if (spy && spy.dailyBars.length >= 21) {
    const rets = computeLogReturns(spy.dailyBars);
    const v5 = stdSample(rets.slice(-5));
    const v20 = stdSample(rets.slice(-20));
    if (v20 > 1e-6) volStress = clamp(v5 / v20, 0.5, 2.5);
    const closes = [...spy.dailyBars.slice(-25).map((b) => b.close), spy.price];
    spyAboveEma20 = spy.price >= ema(closes, 20) * 0.996;
  }

  let regime = 'constructive';
  let riskScalar = 1.0;
  if (!spyAboveEma20 && breadth < 0.35 && volStress > 1.35) {
    regime = 'defensive';
    riskScalar = 0.45;
  } else if (!spyAboveEma20 || breadth < 0.48 || volStress > 1.50) {
    regime = 'neutral_cautious';
    riskScalar = 0.76;
  }

  return {
    regime,
    breadth,
    volStress,
    spyAboveSma20: spyAboveEma20,
    riskScalar,
  };
}

/**
 * Evaluate multi-factor signals and expected annualized excess return for every universe asset.
 * @param {Map<string, object>} snapshots
 * @param {number} dailyRf Daily risk-free rate fraction from predicted.gg window (default ~0.00017)
 */
export function evaluateUniverseSignals(snapshots, dailyRf = 0.00017) {
  const annRf = dailyRf * 252;
  const marketRegime = detectMarketRegime(snapshots);
  const rawActiveScores = [];
  const prelim = new Map();

  for (const [symbol, snap] of snapshots.entries()) {
    const annVol = computeBlendedAnnualVol(snap.dailyBars, snap.intradayBars, snap.tier);
    const dailyVol = annVol / Math.sqrt(252);

    if (snap.tier === 'reserve') {
      prelim.set(symbol, {
        symbol,
        tier: snap.tier,
        price: snap.price,
        annVol,
        dailyVol,
        trendZ: 0,
        vwapZ: 0,
        rsi14: 50,
        compositeScore: 0.25,
        // T-bill / box-spread ETFs track annualized risk-free yield minus ~15 bps expense ratio
        expectedExcessAnn: Math.max(0.001, annRf * 0.05),
        eligible: !snap.halted && !snap.divExToday && snap.sourceDiscrepancy <= 0.01,
      });
      continue;
    }

    const z5 = horizonZ(snap.dailyBars, snap.price, 5, dailyVol);
    const z10 = horizonZ(snap.dailyBars, snap.price, 10, dailyVol);
    const z20 = horizonZ(snap.dailyBars, snap.price, 20, dailyVol);
    const dailyCloses = [...snap.dailyBars.slice(-25).map((b) => b.close), snap.price];
    const ema8 = ema(dailyCloses, 8);
    const ema21 = ema(dailyCloses, 21);
    const emaZ =
      ema21 > 0 ? clamp(Math.log(ema8 / ema21) / (Math.max(0.003, dailyVol) * 3.0), -2.5, 2.5) : 0;
    const trendZ = 0.35 * z5 + 0.25 * z10 + 0.15 * z20 + 0.25 * emaZ;

    const { vwap, vwapZ } = computeSessionVwap(snap.intradayBars, snap.price, dailyVol);
    const rsi14 = computeWilderRsi(snap.intradayBars, 14);
    const rsiMeanRev = clamp((50 - rsi14) / 26, -1.25, 1.25);

    // Intraday mean-reversion pullback score: rewards buying mild dips below session VWAP
    // within positive multi-day uptrends and penalizes chasing overbought spikes.
    const intradayRev = clamp(-0.55 * vwapZ + 0.45 * rsiMeanRev, -1.5, 1.5);

    // Structural defensive & quality risk premium prior (rewards low-beta compounders for gamma=10)
    const structuralPrior =
      snap.tier === 'core'
        ? symbol === 'USMV' || symbol === 'QUAL'
          ? 0.42
          : 0.34
        : snap.tier === 'macro'
          ? 0.32
          : snap.tier === 'sector'
            ? 0.24
            : 0.20;

    const composite = 0.52 * trendZ + 0.26 * intradayRev + structuralPrior;
    rawActiveScores.push(composite);

    prelim.set(symbol, {
      symbol,
      tier: snap.tier,
      price: snap.price,
      vwap,
      annVol,
      dailyVol,
      trendZ,
      vwapZ,
      rsi14,
      intradayRev,
      composite,
      eligible: !snap.halted && !snap.divExToday && snap.sourceDiscrepancy <= 0.015,
    });
  }

  const crossMean = mean(rawActiveScores);
  const signals = new Map();

  for (const [symbol, item] of prelim.entries()) {
    if (item.tier === 'reserve') {
      signals.set(symbol, item);
      continue;
    }
    const relStrength = item.composite - crossMean;
    // Blend absolute time-series alpha (65%) + cross-sectional relative strength (35%)
    const blendedSharpeSignal = clamp(0.65 * item.composite + 0.35 * relStrength, -1.5, 1.8);
    // Map signal into conservative annualized information ratio [0, ~1.05] * annVol
    const expectedInfoRatio = Math.max(0, blendedSharpeSignal * 0.62) * marketRegime.riskScalar;
    const expectedExcessAnn = expectedInfoRatio * item.annVol;

    signals.set(symbol, {
      ...item,
      relStrength,
      expectedInfoRatio,
      expectedExcessAnn,
    });
  }

  return {
    regime: marketRegime,
    signals,
  };
}
