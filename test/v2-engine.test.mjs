// Comprehensive offline verification suite for Meridian VWAP Alpha v3.1 (Node 22 built-in test runner).
// Verifies:
//   1. Pruned 8-symbol ultra-liquid 1x mega-cap & index universe (SPY, QQQ, NVDA, AAPL, MSFT, META, AMZN, GOOGL)
//   2. Final-Day Par-Aware Profit-Lock Ratchet (never halts < $100,050; arms Math.max(100025, peak - 45) at >= $100,055;
//      lifts Stage-B floor above 5-split rf-adjusted MPPM(10)>0 par hurdle ~$100,089.22; keeps -0.22% hard daily stop)
//   3. Anti-churn 45m exit cooldown, <= 3.5 bps spread gate, ER >= 0.30, >= 75% cash reserve, and 15:50 ET EOD flatten
//   4. Triple-locked BTC-USD resting bind order protection (ord_db2kzqkegxkqeumroavlk5ha7u & mf1:*)

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { V3_UNIVERSE } from '../src/feeds.mjs';
import { computeKaufmanEr } from '../src/signals.mjs';
import {
  buildV3Portfolio,
  computeExactMppmParEquity,
  createFreshDayBracket,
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

test('V3.1 universe is strictly the 8 ultra-liquid tight-spread 1x mega-caps & broad indices', () => {
  const expected = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL'];
  const actual = V3_UNIVERSE.map((u) => u.symbol);
  assert.deepEqual(actual, expected);
  for (const u of V3_UNIVERSE) {
    assert.ok(u.maxWeight <= 0.075, `${u.symbol} maxWeight exceeds 7.5%`);
  }
});

test('Par-Aware Final-Day Profit-Lock Ratchet never halts below $100,050 and locks green above par', () => {
  // Simulate Wednesday Dec 30 starting from Tuesday's $99,858.27 cash close
  let state = createFreshDayBracket('2026-12-30', 99_858.27);

  // +0.12% ($99,978) and +0.19% ($100,048) MUST NOT arm or halt below $100,050!
  state = updateIntradayBracketState(state, 99_978.0);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, null);

  state = updateIntradayBracketState(state, 100_048.0);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, null);

  // Pullback from $100,048 to $99,960 MUST NOT profit-halt (still hunting par!)
  state = updateIntradayBracketState(state, 99_960.0);
  assert.equal(state.dailyHalted, false);

  // Crossing >= $100,055 ($100,062) arms Stage-A par floor Math.max(100025, 100062 - 45) = $100,025!
  state = updateIntradayBracketState(state, 100_062.0);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorEquity, 100_025);

  // Climbing to $100,180 trails floor to 100180 - 45 = $100,135 (uncapped upside!)
  state = updateIntradayBracketState(state, 100_180.0);
  assert.equal(state.dailyHalted, false);
  assert.ok(state.lockedFloorEquity >= 100_135);

  // Pullback to $100,134 (<= floor) flattens 100% to green cash > $100,130!
  state = updateIntradayBracketState(state, 100_134.0);
  assert.equal(state.dailyHalted, true);
  assert.match(state.haltReason, /par_profit_lock_ratchet/);
});

test('Stage-B 5-split rf-adjusted MPPM(10)>0 par hurdle lifts lock floor above $100,105 when prior splits carry rf', () => {
  const priorSplits = [
    { day: '2026-12-23', return: '0', rf: '0.00016984127' },
    { day: '2026-12-24', return: '0', rf: '0.00016984127' },
    { day: '2026-12-28', return: '-0.000021347482', rf: '0.00016984127' },
    { day: '2026-12-29', return: '-0.001396007707', rf: '0.00016984127' },
  ];
  const todayRf = 0.00016984127;
  const openEq = 99_858.2674612393;

  const exactPar = computeExactMppmParEquity(priorSplits, openEq, todayRf, 10);
  assert.ok(exactPar > 100_088 && exactPar < 100_091, `Expected ~$100,089.22, got ${exactPar}`);

  let state = createFreshDayBracket('2026-12-30', openEq);
  // Rally to $100,140 crosses Stage-B (exactPar + $35) -> lifts floor to Math.max(exactPar + 16, 100140 - 42) >= $100,105.22!
  state = updateIntradayBracketState(state, 100_140.0, undefined, priorSplits, todayRf);
  assert.equal(state.dailyHalted, false);
  assert.ok(state.lockedFloorEquity >= 100_105, `Expected floor >= $100,105, got ${state.lockedFloorEquity}`);

  // Verify locking at lockedFloorEquity yields strictly POSITIVE 5-split MPPM(gamma=10) > 0!
  const wedRet = (state.lockedFloorEquity - openEq) / openEq;
  const fiveSplitMppm = estimateMppm(
    [0, 0, -0.000021347482, -0.001396007707, wedRet],
    [todayRf, todayRf, todayRf, todayRf, todayRf],
    10,
  );
  assert.ok(fiveSplitMppm > 0.007, `Expected 5-split MPPM(10) > 0, got ${fiveSplitMppm}`);

  // Separate check: disciplined -0.22% daily hard stop (~$220 max Wednesday risk)
  let lossState = createFreshDayBracket('2026-12-30', openEq);
  lossState = updateIntradayBracketState(lossState, 99_635.0, undefined, priorSplits, todayRf);
  assert.equal(lossState.dailyHalted, true);
  assert.match(lossState.haltReason, /hard_daily_stop/);
});

test('Anti-churn 45m cooldown, ER >= 0.30, <= 3.5 bps spread gate, bucket deduplication, and >= 75% cash reserve', () => {
  assert.ok(computeKaufmanEr([100, 100.2, 100.5, 100.8, 101.1, 101.4], 5) > 0.99);
  assert.ok(computeKaufmanEr([100, 101, 100, 101, 100, 100.1], 5) < 0.10);

  const snapshots = new Map([
    ['SPY', { symbol: 'SPY', maxWeight: 0.075 }],
    ['QQQ', { symbol: 'QQQ', maxWeight: 0.075 }],
    ['NVDA', { symbol: 'NVDA', maxWeight: 0.070 }],
    ['MSFT', { symbol: 'MSFT', maxWeight: 0.075 }],
    ['AAPL', { symbol: 'AAPL', maxWeight: 0.075 }],
    ['AMZN', { symbol: 'AMZN', maxWeight: 0.070 }],
  ]);

  const signals = [
    { symbol: 'SPY', bucket: 'BROAD_US_INDEX', eligible: true, regimePermitted: true, spreadBps: 0.2, kaufmanEr: 0.58, score: 1.05, annVol: 0.12, vwapZ: 0.4 },
    { symbol: 'QQQ', bucket: 'BROAD_US_INDEX', eligible: true, regimePermitted: true, spreadBps: 0.3, kaufmanEr: 0.52, score: 0.98, annVol: 0.15, vwapZ: 0.3 },
    // NVDA has 4.8 bps spread (> 3.5 bps v3.1 limit) -> skipped!
    { symbol: 'NVDA', bucket: 'SEMIS', eligible: true, regimePermitted: true, spreadBps: 4.8, kaufmanEr: 0.60, score: 1.10, annVol: 0.32, vwapZ: 0.5 },
    // AMZN exited 20 minutes ago (< 45m cooldown) -> skipped!
    { symbol: 'AMZN', bucket: 'ECOMMERCE_CLOUD', eligible: true, regimePermitted: true, spreadBps: 0.9, kaufmanEr: 0.55, score: 1.02, annVol: 0.22, vwapZ: 0.4 },
    { symbol: 'MSFT', bucket: 'ENTERPRISE_CLOUD', eligible: true, regimePermitted: true, spreadBps: 1.2, kaufmanEr: 0.62, score: 0.95, annVol: 0.18, vwapZ: 0.4 },
    { symbol: 'AAPL', bucket: 'CONSUMER_TECH', eligible: true, regimePermitted: true, spreadBps: 0.8, kaufmanEr: 0.44, score: 0.88, annVol: 0.17, vwapZ: 0.3 },
  ];

  const dayState = createFreshDayBracket('2026-12-30', 99_858.27);
  dayState.stoppedSymbols.AMZN = { atPrice: 273.5, reason: 'full_exit_cooldown', ts: Date.now() - 20 * 60 * 1000 };

  const plan = buildV3Portfolio({
    signals,
    snapshots,
    positions: new Map(),
    dayState,
    todayKey: '2026-12-30',
    minutesSinceOpen: 45,
    minutesToClose: 200,
  });

  assert.equal(plan.mode, 'active_vwap_1x');
  assert.equal(plan.targetWeights.has('QQQ'), false);
  assert.equal(plan.targetWeights.has('NVDA'), false);
  assert.equal(plan.targetWeights.has('AMZN'), false);
  assert.deepEqual([...plan.targetWeights.keys()], ['SPY', 'MSFT', 'AAPL']);
  assert.ok(plan.grossWeight <= 0.25 + 1e-9);
  assert.ok(plan.cashReserveWeight >= 0.75 - 1e-9);
});

test('15:50 ET (20:50Z) EOD flatten, single-slice execution at 461 fills, and triple-locked BTC-USD bind protection', async () => {
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-30', minutesToClose: 11, nyMinutesOfDay: 15 * 60 + 49 }), false);
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-30', minutesToClose: 10, nyMinutesOfDay: 15 * 60 + 50 }), true);

  const bindMeta = {
    handle: 'meridian-vwap-alpha',
    orderId: 'ord_db2kzqkegxkqeumroavlk5ha7u',
    clientOrderId: 'mf1:arfowqbykpdwpb2khrlz5lb2liahjzesduyekght',
  };
  assert.equal(
    isProtectedBindOrder(
      { id: bindMeta.orderId, client_order_id: bindMeta.clientOrderId, symbol: 'BTC-USD', asset_class: 'crypto' },
      bindMeta,
    ),
    true,
  );

  // With 461 existing fills (>= 14), $7,200 SPY allocation executes as 1 clean 8-bps collared slice (zero extra churn)
  const slices = buildOrderSlices({
    symbol: 'SPY',
    side: 'buy',
    totalDeltaNotional: 7_200,
    heldQty: 0,
    price: 737.0,
    windowFills: 461,
  });
  assert.equal(slices.length, 1);
  assert.equal(slices[0].limit_price, '737.59');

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
          { id: 'ord_461', client_order_id: 'mf1.444b425e.461', asset_class: 'stock', symbol: 'MSFT' },
        ],
      }),
    );
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const seq = await reconcileVenueSeq(`http://127.0.0.1:${srv.address().port}`, 'k', 0);
    assert.equal(seq, 461);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
