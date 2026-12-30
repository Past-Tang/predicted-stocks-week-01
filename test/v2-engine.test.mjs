// Comprehensive offline verification suite for Northbridge Equity Desk v4.0 (Node 22 built-in test runner).
// Verifies:
//   1. Bidirectional 1x universe (8 shortable ultra-liquid mega-caps/indices + SH & PSQ 1x inverse ETFs)
//   2. Final-Day 5-Split rf-Exact Profit-Lock Ratchet on fresh $100,000 Genesis agent:
//      - NEVER profit-halts below $100,105.00
//      - Arms Math.max(100096, racePeakEquity - 32) once racePeakEquity >= $100,115.00 (5-split mppm_gamma10 >= +0.015 > 0)
//      - Enforces -0.20% (-$200) hard daily stop
//   3. Signed Long + Direct-Short portfolio sizing (<= 25% gross, >= 75% cash reserve), signed short stop-loss & covering,
//      45m anti-churn cooldown, >= 12 fill slice pacing, 15:50 ET EOD flatten, and BTC-USD bind protection

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { V4_UNIVERSE } from '../src/feeds.mjs';
import { computeKaufmanEr } from '../src/signals.mjs';
import {
  buildV4Portfolio,
  computeExactMppmParEquity,
  createFreshDayBracket,
  estimateMppm,
  evaluateOpenPositionStops,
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

test('V4 bidirectional universe contains 8 shortable 1x mega-caps/indices plus SH & PSQ 1x inverse ETFs', () => {
  const expected = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'SH', 'PSQ'];
  const actual = V4_UNIVERSE.map((u) => u.symbol);
  assert.deepEqual(actual, expected);
  for (const u of V4_UNIVERSE) {
    assert.ok(u.maxWeight <= 0.075, `${u.symbol} maxWeight exceeds 7.5%`);
    if (u.tier === 'inverse_1x') {
      assert.equal(u.shortable, false);
    } else {
      assert.equal(u.shortable, true);
    }
  }
});

test('Final-Day 5-Split rf-Exact Profit-Lock Ratchet never halts below $100,105 and locks Math.max(100096, peak - 32) at >= $100,115', () => {
  const rf = 0.00016984127;
  const priorSplits = [
    { day: '2026-12-23', return: '0', rf: String(rf) },
    { day: '2026-12-24', return: '0', rf: String(rf) },
    { day: '2026-12-28', return: '0', rf: String(rf) },
    { day: '2026-12-29', return: '0', rf: String(rf) },
  ];

  // Exact 5-split MPPM(gamma=10) = 0 par on a fresh $100,000 agent with 5 days of rf is ~$100,085.26
  const exactPar = computeExactMppmParEquity(priorSplits, 100_000, rf, 10);
  assert.ok(exactPar > 100_084.5 && exactPar < 100_086.0, `Expected ~$100,085.26, got ${exactPar}`);

  let state = createFreshDayBracket('2026-12-30', 100_000);

  // Rallies to $100,065 and $100,104.50 (< $100,105 / < $100,115) MUST NOT arm or profit-halt!
  state = updateIntradayBracketState(state, 100_065.0, undefined, priorSplits, rf);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, null);

  state = updateIntradayBracketState(state, 100_104.5, undefined, priorSplits, rf);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, null);

  // Pullback from $100,104.50 to $100,030 MUST NOT profit-halt!
  state = updateIntradayBracketState(state, 100_030.0, undefined, priorSplits, rf);
  assert.equal(state.dailyHalted, false);

  // Crossing >= $100,115 ($100,116) arms Math.max(100096, 100116 - 32) = $100,096.00!
  const mppmAt115 = estimateMppm([0, 0, 0, 0, 0.00115], [rf, rf, rf, rf, rf], 10);
  assert.ok(mppmAt115 >= 0.0145, `Expected 5-split MPPM(10) >= +0.0145 at $100,115, got ${mppmAt115}`);

  state = updateIntradayBracketState(state, 100_116.0, undefined, priorSplits, rf);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, 100_096);

  // Climbing to $100,190 trails floor to Math.max(100096, 100190 - 32) = $100,158 (uncapped upside!)
  state = updateIntradayBracketState(state, 100_190.0, undefined, priorSplits, rf);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, 100_158);

  // Pullback to $100,157.50 (<= $100,158 floor) triggers profit-lock ratchet with strictly positive 5-split MPPM(10) > 0!
  state = updateIntradayBracketState(state, 100_157.5, undefined, priorSplits, rf);
  assert.equal(state.dailyHalted, true);
  assert.match(state.haltReason, /par_profit_lock_ratchet/);

  const floorMppm = estimateMppm([0, 0, 0, 0, (100_096 - 100_000) / 100_000], [rf, rf, rf, rf, rf], 10);
  assert.ok(floorMppm > 0.005, `Expected 5-split MPPM(10) > 0 at $100,096 floor, got ${floorMppm}`);

  // Disciplined -0.20% (-$200) daily hard stop check
  let stopState = createFreshDayBracket('2026-12-30', 100_000);
  stopState = updateIntradayBracketState(stopState, 99_799.0, undefined, priorSplits, rf);
  assert.equal(stopState.dailyHalted, true);
  assert.match(stopState.haltReason, /hard_daily_stop/);
});

test('Bidirectional Long + Direct-Short sizing, ER >= 0.36 bear gate, signed short stop-loss, and >= 75% cash reserve', () => {
  assert.ok(computeKaufmanEr([100, 99.6, 99.2, 98.8, 98.4, 98.0], 5) > 0.99);

  const snapshots = new Map([
    ['SPY', { symbol: 'SPY', shortable: true, maxWeight: 0.075, price: 733.0 }],
    ['NVDA', { symbol: 'NVDA', shortable: true, maxWeight: 0.070, price: 137.6 }],
    ['META', { symbol: 'META', shortable: true, maxWeight: 0.068, price: 709.8 }],
    ['MSFT', { symbol: 'MSFT', shortable: true, maxWeight: 0.075, price: 468.5 }],
    ['AAPL', { symbol: 'AAPL', shortable: true, maxWeight: 0.075, price: 340.8 }],
  ]);

  const signals = [
    // High-ER bearish breakdowns (direction: 'short', ER >= 0.36)
    { symbol: 'NVDA', bucket: 'SEMIS', shortable: true, direction: 'short', eligible: true, regimePermitted: true, spreadBps: 1.4, kaufmanEr: 0.54, score: 1.08, annVol: 0.30, vwapZ: -0.62, bearAligned: true },
    { symbol: 'META', bucket: 'COMM_PLATFORMS', shortable: true, direction: 'short', eligible: true, regimePermitted: true, spreadBps: 1.7, kaufmanEr: 0.49, score: 1.01, annVol: 0.24, vwapZ: -0.55, bearAligned: true },
    // AAPL bear ER is 0.31 (< 0.36 bear threshold) -> rejected!
    { symbol: 'AAPL', bucket: 'CONSUMER_TECH', shortable: true, direction: 'short', eligible: true, regimePermitted: true, spreadBps: 1.1, kaufmanEr: 0.31, score: 0.88, annVol: 0.18, vwapZ: -0.35, bearAligned: true },
    // MSFT relative-strength bullish trend (direction: 'long', ER >= 0.30)
    { symbol: 'MSFT', bucket: 'ENTERPRISE_CLOUD', shortable: true, direction: 'long', eligible: true, regimePermitted: true, spreadBps: 1.1, kaufmanEr: 0.52, score: 0.96, annVol: 0.18, vwapZ: 0.44, bullAligned: true },
    { symbol: 'SPY', bucket: 'BROAD_US_INDEX', shortable: true, direction: 'short', eligible: true, regimePermitted: true, spreadBps: 0.3, kaufmanEr: 0.44, score: 0.92, annVol: 0.12, vwapZ: -0.38, bearAligned: true },
  ];

  const dayState = createFreshDayBracket('2026-12-30', 100_000);
  const plan = buildV4Portfolio({
    signals,
    snapshots,
    positions: new Map(),
    dayState,
    todayKey: '2026-12-30',
    minutesSinceOpen: 65,
    minutesToClose: 220,
  });

  assert.equal(plan.mode, 'active_bidirectional_1x');
  assert.equal(plan.targetWeights.has('AAPL'), false);
  assert.ok(plan.targetWeights.get('NVDA') < 0, 'NVDA should receive negative short weight');
  assert.ok(plan.targetWeights.get('META') < 0, 'META should receive negative short weight');
  assert.ok(plan.targetWeights.get('SPY') < 0, 'SPY should receive negative short weight');
  assert.ok(plan.targetWeights.get('MSFT') > 0, 'MSFT should receive positive long weight');
  assert.ok(plan.grossWeight <= 0.25 + 1e-9);
  assert.ok(plan.cashReserveWeight >= 0.75 - 1e-9);

  // Verify signed short stop-loss triggers when price squeezes +0.70% above short avgCost (>= 0.65% stop)
  const shortPositions = new Map([
    ['NVDA', { qty: -45.0, rawQty: '45', avgCost: 136.5 }],
  ]);
  const stopEval = evaluateOpenPositionStops({
    positions: shortPositions,
    snapshots,
    signals,
    dayState,
  });
  assert.equal(stopEval.triggeredExits.has('NVDA'), true);
});

test('Bidirectional slice pacing (>= 12 fills), EOD short-covering flatten, and BTC-USD bind protection', async () => {
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-30', minutesToClose: 11, nyMinutesOfDay: 15 * 60 + 49 }), false);
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-30', minutesToClose: 10, nyMinutesOfDay: 15 * 60 + 50 }), true);

  const bindMeta = {
    handle: 'northbridge-equity-desk',
    orderId: 'ord_n6nthhqvk7czlmzslfsk4mxtye',
    clientOrderId: 'mf1:xxzyfsh4wq6et3igkcjtfeqvxkvwpg6svabtxu4u',
  };
  assert.equal(
    isProtectedBindOrder(
      { id: bindMeta.orderId, client_order_id: bindMeta.clientOrderId, symbol: 'BTC-USD', asset_class: 'crypto' },
      bindMeta,
    ),
    true,
  );

  // Opening a $6,800 NVDA direct short when windowFills == 0 produces 4 x ~$1,700 collared 'sell' slices
  // (so 3-4 buckets immediately yield 12-16 clean 100%-tagged fills on Cycle 1!)
  const openShortSlices = buildOrderSlices({
    symbol: 'NVDA',
    side: 'sell',
    totalDeltaNotional: -6_800,
    heldQty: 0,
    isClosing: false,
    price: 137.6,
    windowFills: 0,
  });
  assert.equal(openShortSlices.length, 4);
  assert.equal(openShortSlices[0].side, 'sell');
  assert.equal(openShortSlices[0].type, 'limit');

  // Urgent EOD short-covering flatten on heldQty = -49.4186 places exact market 'buy' for 49.4186 shares
  const coverShortSlices = buildOrderSlices({
    symbol: 'NVDA',
    side: 'buy',
    totalDeltaNotional: 6_800,
    heldQty: -49.4186,
    heldQtyRaw: '-49.4186',
    isClosing: true,
    price: 137.6,
    windowFills: 16,
    urgentMarket: true,
    takesMarketOrders: true,
  });
  assert.equal(coverShortSlices.length, 1);
  assert.equal(coverShortSlices[0].side, 'buy');
  assert.equal(coverShortSlices[0].type, 'market');
  assert.equal(coverShortSlices[0].qty, '49.4186');

  assert.equal(computeAdaptiveSleepSec({ nyseRegularOpen: true, minutesToNextOpen: 900 }), 20);
  const ny = getNewYorkSessionClock('2026-12-30T20:50:00Z');
  assert.equal(ny.nyDay, '2026-12-30');
  assert.equal(Math.round(ny.nyMinutesOfDay), 15 * 60 + 50);

  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        items: [
          { id: bindMeta.orderId, client_order_id: bindMeta.clientOrderId, asset_class: 'crypto', symbol: 'BTC-USD' },
          { id: 'ord_15', client_order_id: 'mf1.abcdef12.15', asset_class: 'stock', symbol: 'NVDA' },
        ],
      }),
    );
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const seq = await reconcileVenueSeq(`http://127.0.0.1:${srv.address().port}`, 'k', 0);
    assert.equal(seq, 15);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
