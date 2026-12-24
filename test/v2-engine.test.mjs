// Comprehensive offline verification suite for Meridian Equity Alpha v2 (Node 22 built-in test runner).
// Verifies:
//   1. 4-tier intraday profit-lock ratchet & -0.95% hard daily stop-loss state machine
//   2. Triple-locked BTC-USD resting bind order protection (ord_foef2ovcbujrg76fshhe5qokgy & mf1:*)
//   3. Monotonic mf1.<commit8>.<seq> preservation across commit8 rotation (>= 40)
//   4. Instrument min_qty / integer-share formatting (MSTU min_qty=1 vs fractional TQQQ/SOXL) & TWAP slicing
//   5. Live NBBO spread filter (> 35 bps skip), ORB observation window, and dynamic EOD flatten-to-cash

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildLeveredBracketPortfolio,
  createFreshDayBracket,
  DEFAULT_RISK_CONFIG,
  estimateMppm,
  evaluateOpenPositionStops,
  shouldFlattenForClose,
  updateIntradayBracketState,
} from '../src/risk.mjs';
import {
  buildOrderSlices,
  computeAdaptiveSleepSec,
  formatInstrumentQty,
  getNewYorkSessionClock,
  isProtectedBindOrder,
  loadPersistedState,
  reconcileVenueSeq,
  savePersistedState,
} from '../src/bot.mjs';
import { getInstrumentMeta } from '../src/feeds.mjs';

test('4-tier intraday profit-lock ratchet and -0.95% hard daily stop-loss', () => {
  let state = createFreshDayBracket('2026-12-28', 100_000);

  // Climb to +1.40% -> arms Tier 1 floor at +0.75%
  state = updateIntradayBracketState(state, 101_400);
  assert.equal(state.dailyHalted, false);
  assert.equal(state.lockedFloorPnl, 0.0075);

  // Climb to +2.60% -> arms Tier 2 trailing floor at +2.60% - 0.55% = +2.05%
  state = updateIntradayBracketState(state, 102_600);
  assert.equal(state.dailyHalted, false);
  assert.ok(Math.abs(state.lockedFloorPnl - 0.0205) < 1e-9);

  // Climb to +4.00% -> arms Tier 3 tight trailing floor at +4.00% - 0.45% = +3.55%
  state = updateIntradayBracketState(state, 104_000);
  assert.equal(state.dailyHalted, false);
  assert.ok(Math.abs(state.lockedFloorPnl - 0.0355) < 1e-9);

  // Pullback to +3.50% (<= +3.55% floor) -> triggers profit_lock_ratchet & halts flat for day
  state = updateIntradayBracketState(state, 103_500);
  assert.equal(state.dailyHalted, true);
  assert.match(state.haltReason, /profit_lock_ratchet/);

  // Separate session: hard -0.95% daily stop truncates left-tail loss immediately
  let lossDay = createFreshDayBracket('2026-12-29', 100_000);
  lossDay = updateIntradayBracketState(lossDay, 99_040); // -0.96%
  assert.equal(lossDay.dailyHalted, true);
  assert.match(lossDay.haltReason, /hard_daily_stop/);

  // Separate session: +5.25% daily target cap locks full profit
  let capDay = createFreshDayBracket('2026-12-30', 100_000);
  capDay = updateIntradayBracketState(capDay, 105_250);
  assert.equal(capDay.dailyHalted, true);
  assert.match(capDay.haltReason, /daily_target_locked/);
});

test('Triple-locked BTC-USD resting bind order protection never allows bind cancellation', () => {
  const bindMeta = {
    handle: 'meridian-equity-alpha',
    orderId: 'ord_foef2ovcbujrg76fshhe5qokgy',
    clientOrderId: 'mf1:ojmhsjrwlhnucv2wu4pwt65pzxx6g5ro6odw6kje',
  };

  // Crypto BTC-USD resting bind order must ALWAYS be protected
  assert.equal(
    isProtectedBindOrder(
      {
        id: 'ord_foef2ovcbujrg76fshhe5qokgy',
        client_order_id: 'mf1:ojmhsjrwlhnucv2wu4pwt65pzxx6g5ro6odw6kje',
        symbol: 'BTC-USD',
        asset_class: 'crypto',
      },
      bindMeta,
    ),
    true,
  );

  // Even if fields were partial, any one of crypto / BTC-USD / mf1: / orderId protects it
  assert.equal(isProtectedBindOrder({ id: 'ord_other', asset_class: 'crypto', symbol: 'ETH-USD' }, bindMeta), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_other', asset_class: 'stock', client_order_id: 'mf1:abc' }, bindMeta), true);

  // Normal open stock limit order with mf1.<commit8>.<seq> IS cancelable during stock rebalance
  assert.equal(
    isProtectedBindOrder(
      {
        id: 'ord_stock123',
        client_order_id: 'mf1.93a55b0d.40',
        symbol: 'TQQQ',
        asset_class: 'stock',
      },
      bindMeta,
    ),
    false,
  );
});

test('Monotonic seq (>= 40) & intraday bracket persist cleanly across RACE_COMMIT8 upgrade', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'meridian-v2-test-'));
  try {
    const stateFile = join(tmp, 'state.json');
    savePersistedState(stateFile, {
      commit8: '93a55b0d',
      seq: 39,
      peakEquity: 100_516.33,
      ordersPlaced: 39,
      dayBracket: createFreshDayBracket('2026-12-28', 100_516.33),
    });

    // Simulate daemon restart under new v2 commit8
    const upgraded = loadPersistedState(stateFile, 'a1b2c3d4');
    assert.equal(upgraded.commit8, 'a1b2c3d4');
    assert.equal(upgraded.seq, 39); // Next order will be mf1.a1b2c3d4.40!
    assert.equal(upgraded.peakEquity, 100_516.33);
    assert.equal(upgraded.dayBracket.day, '2026-12-28');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Instrument min_qty formatting (integer MSTU vs fractional TQQQ) and <= $11.5k TWAP slicing', () => {
  assert.equal(formatInstrumentQty(148.87, getInstrumentMeta('MSTU')), '148');
  assert.equal(formatInstrumentQty(0.75, getInstrumentMeta('MSTU')), '0');
  assert.equal(formatInstrumentQty(215.34567, getInstrumentMeta('TQQQ')), '215.3456');

  // $28,000 buy on TQQQ @ $54.24 -> 3 TWAP child slices <= $11,500 each
  const buySlices = buildOrderSlices({
    symbol: 'TQQQ',
    side: 'buy',
    totalDeltaNotional: 28_000,
    heldQty: 0,
    price: 54.24,
  });
  assert.equal(buySlices.length, 3);
  for (const s of buySlices) {
    assert.equal(s.type, 'limit');
    assert.equal(s.side, 'buy');
    assert.ok(Number(s.qty) * Number(s.limit_price) <= 11_550);
  }

  // Multi-slice full exit of 600 shares SOXL @ $40.00 ($24,000 -> 3 slices summing to exact 600 shares)
  const sellSlices = buildOrderSlices({
    symbol: 'SOXL',
    side: 'sell',
    totalDeltaNotional: -24_000,
    heldQty: 600,
    heldQtyRaw: '600',
    price: 40.0,
    urgentMarket: true,
    takesMarketOrders: true,
  });
  assert.equal(sellSlices.length, 3);
  const sumSold = sellSlices.reduce((acc, s) => acc + Number(s.qty), 0);
  assert.ok(Math.abs(sumSold - 600) < 1e-6);
});

test('Spread filter (>35 bps), ORB observation window, EOD flatten, and dual-cadence polling', () => {
  const snapshots = new Map([
    ['TQQQ', { symbol: 'TQQQ', price: 54.5, maxWeight: 0.50 }],
    ['SOXL', { symbol: 'SOXL', price: 38.8, maxWeight: 0.48 }],
  ]);
  const signals = [
    {
      pairId: 'nasdaq100',
      driver: 'QQQ',
      driverDailyVol: 0.012,
      orReady: true,
      direction: 'bull',
      conviction: 1.15,
      chosenSymbol: 'TQQQ',
      chosenLeverage: 3,
      chosenMaxWeight: 0.50,
      tradeSpreadBps: 48.0, // > 35 bps stub spread -> MUST BE SKIPPED!
      eligible: true,
    },
    {
      pairId: 'semis',
      driver: 'SOXX',
      driverDailyVol: 0.016,
      orReady: true,
      direction: 'bull',
      conviction: 1.05,
      chosenSymbol: 'SOXL',
      chosenLeverage: 3,
      chosenMaxWeight: 0.48,
      tradeSpreadBps: 3.2, // <= 35 bps clean NBBO -> ACCEPTED!
      eligible: true,
    },
  ];
  const dayState = createFreshDayBracket('2026-12-28', 100_516);

  // During first 12m (minutesSinceOpen = 5), stays in opening_range_observation (0 new levered weights)
  const earlyPlan = buildLeveredBracketPortfolio({
    pairSignals: signals,
    snapshots,
    positions: new Map(),
    dayState,
    todayKey: '2026-12-28',
    minutesSinceOpen: 5,
    minutesToClose: 385,
  });
  assert.equal(earlyPlan.mode, 'opening_range_observation');
  assert.equal(earlyPlan.grossWeight, 0);

  // At minutesSinceOpen = 25, TQQQ (48 bps spread) is filtered out and SOXL (3.2 bps) is selected
  const activePlan = buildLeveredBracketPortfolio({
    pairSignals: signals,
    snapshots,
    positions: new Map(),
    dayState,
    todayKey: '2026-12-28',
    minutesSinceOpen: 25,
    minutesToClose: 365,
  });
  assert.equal(activePlan.mode, 'active_bracket');
  assert.equal(activePlan.targetWeights.has('TQQQ'), false);
  assert.ok((activePlan.targetWeights.get('SOXL') ?? 0) > 0.25);

  // Dynamic EOD flatten: 10m normal day vs 15m final day (2026-12-30)
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-28', minutesToClose: 12 }), false);
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-28', minutesToClose: 9.5 }), true);
  assert.equal(shouldFlattenForClose({ todayKey: '2026-12-30', minutesToClose: 14.5 }), true);

  // Per-position -1.80% stop triggers immediate exit
  const stopEval = evaluateOpenPositionStops({
    positions: new Map([['SOXL', { qty: 500, avgCost: 40.0 }]]),
    snapshots: new Map([['SOXL', { symbol: 'SOXL', price: 39.2, tier: 'levered_bull' }]]), // -2.0%
    pairSignals: signals,
    dayState,
  });
  assert.equal(stopEval.triggeredExits.has('SOXL'), true);

  // Dual-cadence sleep & NY clock
  assert.equal(computeAdaptiveSleepSec({ nyseRegularOpen: true, minutesToNextOpen: 1440 }), 20);
  assert.equal(computeAdaptiveSleepSec({ nyseRegularOpen: false, minutesToNextOpen: 2.5 }), 20);
  assert.equal(computeAdaptiveSleepSec({ nyseRegularOpen: false, minutesToNextOpen: 180 }), 240);
  const ny = getNewYorkSessionClock('2026-12-28T14:45:00Z');
  assert.equal(ny.nyDay, '2026-12-28');
  assert.ok(Math.abs(ny.minutesSinceRegularOpen - 15) < 0.01);

  // MPPM(10) exact check
  const score = estimateMppm([0.001212, 0.003947, 0.032, 0.032, 0.032], [0.00017], 10);
  assert.ok(score > 4.7 && score < 4.8);
});

test('reconcileVenueSeq recovers global highest mf1.<any_commit8>.<seq> (>= 39 -> next 40) across commits', async () => {
  const srv = createServer((req, res) => {
    if (req.url?.startsWith('/v1/orders')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          items: [
            { id: 'ord_foef2ovcbujrg76fshhe5qokgy', client_order_id: 'mf1:ojmhsjrwlhnucv2wu4pwt65pzxx6g5ro6odw6kje', asset_class: 'crypto', symbol: 'BTC-USD' },
            { id: 'ord_1', client_order_id: 'mf1.93a55b0d.1', asset_class: 'stock', symbol: 'SGOV' },
            { id: 'ord_39', client_order_id: 'mf1.93a55b0d.39', asset_class: 'stock', symbol: 'QQQ' },
          ],
          has_more: false,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const maxSeq = await reconcileVenueSeq(baseUrl, 'test-key', 0);
    assert.equal(maxSeq, 39);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
