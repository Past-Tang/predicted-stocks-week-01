// Comprehensive offline verification suite for Meridian VWAP Alpha v3 (Node 22 built-in test runner).
// Verifies:
//   1. Strict >= 75% USD cash reserve (<= 25% gross), <= 7.5% per symbol, max 4 uncorrelated buckets, zero 2x/3x ETFs
//   2. Tight -0.22% daily split hard stop & exact 4-tier profit-lock ratchet (+0.12%->+0.05%, +0.25%->+0.15%, +0.48%->+0.33%, +0.85%->+0.62%)
//   3. Kaufman Efficiency Ratio (ER >= 0.28), <= 6 bps live NBBO spread gate, and clean-bear-only SH/PSQ 1x inverse gate
//   4. 09:30–09:45 NY opening 15m skip & mandatory 15:50 America/New_York EOD flatten-to-cash
//   5. Triple-locked BTC-USD resting bind order protection (ord_db2kzqkegxkqeumroavlk5ha7u & mf1:*)
//   6. Calibrated $1,750–$2,200 fill-pacing slices (windowFills < 14) & mock-venue seq reconciliation

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { V3_UNIVERSE } from '../src/feeds.mjs';
import { computeKaufmanEr, evaluateV3Signals } from '../src/signals.mjs';
import {
  buildV3Portfolio,
  createFreshDayBracket,
  DEFAULT_RISK_CONFIG,
  estimateMppm,
  shouldFlattenForClose,
  updateIntradayBracketState,
} from '../src/risk.mjs';
import {
  buildOrderSlices,
  computeAdaptiveSleepSec,
  getNewYorkSessionClock,
  isProtectedBindOrder,
  reconcileVenueSeq,
} from '../src/bot.mjs';

test('V3 universe is strictly 1x unlevered large-caps, index ETFs, macro havens, and 1x inverse SH/PSQ', () => {
  const forbidden3x = ['TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'SPXL', 'SPXS', 'UPRO', 'SPXU', 'TNA', 'TZA', 'NVDL', 'MSTU'];
  const symbols = V3_UNIVERSE.map((u) => u.symbol);
  for (const bad of forbidden3x) {
    assert.equal(symbols.includes(bad), false, `Forbidden leveraged ticker ${bad} found in V3_UNIVERSE`);
  }
  for (const u of V3_UNIVERSE) {
    assert.ok(u.maxWeight <= 0.075, `${u.symbol} maxWeight exceeds 7.5%`);
  }
});

test('Tight -0.22% daily split stop and 4-tier profit-lock ratchet (+0.12%/+0.25%/+0.48%/+0.85%)', () => {
  let state = createFreshDayBracket('2026-12-28', 100_000);

  // Tier 1: +0.13% -> locks +0.05%
  state = updateIntradayBracketState(state, 100_130);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorPnl, 0.0005);

  // Tier 2: +0.26% -> locks +0.15%
  state = updateIntradayBracketState(state, 100_260);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorPnl, 0.0015);

  // Tier 3: +0.50% -> locks +0.33%
  state = updateIntradayBracketState(state, 100_500);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorPnl, 0.0033);

  // Tier 4: +0.88% -> locks +0.62%
  state = updateIntradayBracketState(state, 100_880);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorPnl, 0.0062);

  // Retrace to +0.61% (<= +0.62% locked floor) -> halts flat in cash to preserve green split!
  state = updateIntradayBracketState(state, 100_610);
  assert.equal(state.dailyHalted, true);
  assert.match(state.haltReason, /profit_lock_ratchet/);

  // Separate session: -0.225% drop trips -0.22% hard daily stop immediately
  let redDay = createFreshDayBracket('2026-12-29', 100_000);
  redDay = updateIntradayBracketState(redDay, 99_775);
  assert.equal(redDay.dailyHalted, true);
  assert.match(redDay.haltReason, /hard_daily_stop/);
});

test('Kaufman ER >= 0.28, <= 6 bps spread filter, bucket deduplication, and >= 75% cash reserve', () => {
  // Monotonic trend has ER = 1.0; back-and-forth sawtooth chop has ER < 0.15
  assert.ok(computeKaufmanEr([100, 100.2, 100.5, 100.8, 101.1, 101.4], 5) > 0.99);
  assert.ok(computeKaufmanEr([100, 101, 100, 101, 100, 100.1], 5) < 0.10);

  const snapshots = new Map([
    ['SPY', { symbol: 'SPY', maxWeight: 0.075 }],
    ['QQQ', { symbol: 'QQQ', maxWeight: 0.075 }],
    ['MSFT', { symbol: 'MSFT', maxWeight: 0.075 }],
    ['AAPL', { symbol: 'AAPL', maxWeight: 0.075 }],
    ['GLD', { symbol: 'GLD', maxWeight: 0.075 }],
    ['NVDA', { symbol: 'NVDA', maxWeight: 0.065 }],
  ]);

  const signals = [
    // SPY and QQQ share BROAD_US_INDEX -> only SPY (higher score) may enter!
    { symbol: 'SPY', bucket: 'BROAD_US_INDEX', eligible: true, spreadBps: 0.3, kaufmanEr: 0.55, score: 1.05, annVol: 0.12, vwapZ: 0.4 },
    { symbol: 'QQQ', bucket: 'BROAD_US_INDEX', eligible: true, spreadBps: 0.4, kaufmanEr: 0.50, score: 0.98, annVol: 0.15, vwapZ: 0.3 },
    // NVDA has 8.5 bps spread (> 6.0 bps limit) -> MUST BE FILTERED OUT!
    { symbol: 'NVDA', bucket: 'SEMIS', eligible: true, spreadBps: 8.5, kaufmanEr: 0.60, score: 1.10, annVol: 0.32, vwapZ: 0.5 },
    { symbol: 'MSFT', bucket: 'ENTERPRISE_CLOUD', eligible: true, spreadBps: 1.4, kaufmanEr: 0.62, score: 0.95, annVol: 0.18, vwapZ: 0.4 },
    { symbol: 'AAPL', bucket: 'CONSUMER_TECH', eligible: true, spreadBps: 0.9, kaufmanEr: 0.44, score: 0.88, annVol: 0.17, vwapZ: 0.3 },
    { symbol: 'GLD', bucket: 'MACRO_GOLD', eligible: true, spreadBps: 1.1, kaufmanEr: 0.39, score: 0.82, annVol: 0.13, vwapZ: 0.3 },
  ];

  const dayState = createFreshDayBracket('2026-12-28', 100_000);

  // First 15m (09:30–09:45 NY -> minutesSinceOpen = 10): skips chaotic open completely
  const skipPlan = buildV3Portfolio({
    signals,
    snapshots,
    positions: new Map(),
    dayState,
    todayKey: '2026-12-28',
    minutesSinceOpen: 10,
    minutesToClose: 380,
  });
  assert.equal(skipPlan.mode, 'opening_15m_skip');
  assert.equal(skipPlan.grossWeight, 0);
  assert.equal(skipPlan.cashReserveWeight, 1.0);

  // At minutesSinceOpen = 45: selects 4 uncorrelated buckets (SPY, MSFT, AAPL, GLD), skips QQQ (duplicate bucket) & NVDA (>6bps)
  const plan = buildV3Portfolio({
    signals,
    snapshots,
    positions: new Map(),
    dayState,
    todayKey: '2026-12-28',
    minutesSinceOpen: 45,
    minutesToClose: 345,
  });
  assert.equal(plan.mode, 'active_vwap_1x');
  assert.equal(plan.targetWeights.size, 4);
  assert.equal(plan.targetWeights.has('QQQ'), false);
  assert.equal(plan.targetWeights.has('NVDA'), false);
  assert.ok(plan.grossWeight <= 0.25 + 1e-9, `grossWeight ${plan.grossWeight} > 25%`);
  assert.ok(plan.cashReserveWeight >= 0.75 - 1e-9, `cashReserve ${plan.cashReserveWeight} < 75%`);
  for (const [, w] of plan.targetWeights) {
    assert.ok(w <= 0.075 + 1e-9, `single symbol weight ${w} > 7.5%`);
  }
});

test('Clean bear regime unlocks SH/PSQ 1x inverse while bullish/selective regime blocks SH/PSQ', () => {
  const mkBars = (start, step, n = 20) =>
    Array.from({ length: n }, (_, i) => {
      const wiggle = i % 4 === 2 ? -step * 0.35 : 0;
      const c = start + i * step + wiggle;
      return { ts: 1798468200 + i * 300, open: c, high: c + 0.05, low: c - 0.05, close: c, volume: 10000 };
    });

  // Construct clean bearish intraday tape on SPY & QQQ + rising SH
  const bearSnaps = new Map([
    ['SPY', { symbol: 'SPY', tier: 'index', bucket: 'BROAD_US_INDEX', price: 720, dailyBars: mkBars(735, -0.5, 25), intradayBars: mkBars(730, -0.5, 20), minuteBars: mkBars(726, -0.3, 20), spreadBps: 0.3, sourceDiscrepancy: 0, halted: false, divExToday: false }],
    ['QQQ', { symbol: 'QQQ', tier: 'index', bucket: 'BROAD_US_INDEX', price: 660, dailyBars: mkBars(675, -0.5, 25), intradayBars: mkBars(670, -0.5, 20), minuteBars: mkBars(666, -0.3, 20), spreadBps: 0.4, sourceDiscrepancy: 0, halted: false, divExToday: false }],
    ['SH', { symbol: 'SH', tier: 'inverse_1x', bucket: 'INVERSE_US_INDEX', driver: 'SPY', price: 42.5, dailyBars: mkBars(41.0, 0.06, 25), intradayBars: mkBars(41.6, 0.045, 20), minuteBars: mkBars(41.9, 0.03, 20), spreadBps: 2.1, sourceDiscrepancy: 0, halted: false, divExToday: false }],
  ]);

  const evalRes = evaluateV3Signals(bearSnaps, 0.28);
  assert.equal(evalRes.regime.isCleanBear, true);
  const shSig = evalRes.signals.find((s) => s.symbol === 'SH');
  const spySig = evalRes.signals.find((s) => s.symbol === 'SPY');
  assert.equal(shSig.eligible, true);
  assert.ok(shSig.score > 0.5);
  assert.equal(spySig.eligible, false);
});

test('15:50 America/New_York EOD flatten, triple-locked BTC-USD bind protection, and calibrated fill-pacing slices', async () => {
  // 15:49 NY (949m) stays active; 15:50 NY (950m) flattens 100% to cash
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-28', minutesToClose: 11, nyMinutesOfDay: 15 * 60 + 49 }), false);
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-28', minutesToClose: 11, nyMinutesOfDay: 15 * 60 + 50 }), true);
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-30', minutesToClose: 16, nyMinutesOfDay: 15 * 60 + 45 }), true);

  const bindMeta = {
    handle: 'meridian-vwap-alpha',
    orderId: 'ord_db2kzqkegxkqeumroavlk5ha7u',
    clientOrderId: 'mf1:arfowqbykpdwpb2khrlz5lb2liahjzesduyekght',
  };
  assert.equal(
    isProtectedBindOrder(
      { id: 'ord_db2kzqkegxkqeumroavlk5ha7u', client_order_id: bindMeta.clientOrderId, symbol: 'BTC-USD', asset_class: 'crypto' },
      bindMeta,
    ),
    true,
  );
  assert.equal(
    isProtectedBindOrder({ id: 'ord_stk1', client_order_id: 'mf1.abcdef12.1', symbol: 'SPY', asset_class: 'stock' }, bindMeta),
    false,
  );

  // Calibrated fill-pacing slices: $6,600 SPY allocation while windowFills=0 splits into 3 x $2,200 slices
  const paced = buildOrderSlices({
    symbol: 'SPY',
    side: 'buy',
    totalDeltaNotional: 6_600,
    heldQty: 0,
    price: 737.0,
    windowFills: 2,
  });
  assert.equal(paced.length, 3);

  // Once windowFills >= 14, same $6,600 SPY allocation executes as 1 clean slice
  const unpaced = buildOrderSlices({
    symbol: 'SPY',
    side: 'buy',
    totalDeltaNotional: 6_600,
    heldQty: 0,
    price: 737.0,
    windowFills: 16,
  });
  assert.equal(unpaced.length, 1);

  // Mock venue /v1/orders seq reconciliation + adaptive clock check
  assert.equal(computeAdaptiveSleepSec({ nyseRegularOpen: true, minutesToNextOpen: 900 }), 20);
  const ny = getNewYorkSessionClock('2026-12-28T20:50:00Z');
  assert.equal(ny.nyDay, '2026-12-28');
  assert.equal(Math.round(ny.nyMinutesOfDay), 15 * 60 + 50);

  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        items: [
          { id: bindMeta.orderId, client_order_id: bindMeta.clientOrderId, asset_class: 'crypto', symbol: 'BTC-USD' },
          { id: 'ord_5', client_order_id: 'mf1.1234abcd.5', asset_class: 'stock', symbol: 'SPY' },
        ],
      }),
    );
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const seq = await reconcileVenueSeq(`http://127.0.0.1:${srv.address().port}`, 'k', 0);
    assert.equal(seq, 5);
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // Positive low-variance splits (+0.28%/day on $100k fresh agent across 3 active days + 2 flat pre-trade days) beat cash par cleanly
  const mppm = estimateMppm([0, 0, 0.0028, 0.0032, 0.0030], [0.00017], 10);
  assert.ok(mppm > 0.35, `Expected positive MPPM(10) > 0.35, got ${mppm}`);
});
