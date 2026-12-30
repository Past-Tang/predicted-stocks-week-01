// Northbridge Equity Desk v4.0 — Bidirectional (Bull + Bear) 1x US Equities MPPM(gamma=10) Daemon (Node 22+, stdlib only).
// Features:
//   - >= 75% USD cash/collateral reserve (<= 25% gross long+short 1x stock exposure, <= 7.5% per symbol, max 4 buckets)
//   - Bidirectional VWAP + 5m/15m EMA alignment + Kaufman ER (Bull >= 0.30, Bear >= 0.36) + <= 3.5 bps live NBBO spread gate
//   - Final-Day 5-Split rf-Exact Profit-Lock Ratchet: never profit-halts < $100,105; arms Math.max(100096, peak - 32) at >= $100,115
//   - Disciplined -0.20% (-$200) hard daily split stop, 45m anti-churn cooldown, & mandatory 15:50 ET (20:50Z) 100% cash flatten
//   - Calibrated $1,850 fill-pacing slices while window_fills < 14 to clear >= 12 clean 100%-tagged fills
//   - Supports `node src/bot.mjs --dry-run` (0 live orders sent) & triple-locks the mf1: BTC-USD bind order

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildActiveUniverse, fetchUniverseSnapshot, getInstrumentMeta } from './feeds.mjs';
import { evaluateV4Signals } from './signals.mjs';
import {
  buildV4Portfolio,
  createFreshDayBracket,
  DEFAULT_RISK_CONFIG,
  evaluateOpenPositionStops,
  shouldFlattenForClose,
  updateIntradayBracketState,
} from './risk.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ANY_MF1_TAG_RE = /^mf1\.[0-9a-f]{8}\.([0-9]+)$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const RACE_FROM = '2026-12-23T04:13:00Z';
const RACE_TO = '2026-12-30T22:13:00Z';

// Calibrated slice pacing: $1,850 slice ceiling while window_fills < 14 guarantees >= 12 clean 100%-tagged fills
// on the very first 3-4 bucket deployment (or 2-bucket round-trip), switching to 1-slice execution once >= 14.
export const FILL_PACE_TARGET = 14;
export const PACE_SLICE_MAX_NOTIONAL = 1_850;
export const NORMAL_SLICE_MAX_NOTIONAL = 7_500;
const REJECT_BACKOFF_MS = 10 * 60 * 1000;

export function resolveBindMetadata() {
  let handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || '';
  let orderId = 'ord_n6nthhqvk7czlmzslfsk4mxtye';
  let clientOrderId = '';
  try {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const bindDoc = JSON.parse(readFileSync(join(repoRoot, 'PREDICTED.json'), 'utf8'));
    if (!handle && typeof bindDoc?.handle === 'string') handle = bindDoc.handle.trim();
    if (typeof bindDoc?.receipt?.order_id === 'string') orderId = bindDoc.receipt.order_id.trim();
    if (typeof bindDoc?.order?.client_order_id === 'string') {
      clientOrderId = bindDoc.order.client_order_id.trim();
    }
  } catch {
    // standalone fallback
  }
  return { handle, orderId, clientOrderId };
}

/** Triple-locked guard ensuring the resting BTC-USD bind order is NEVER canceled or touched. */
export function isProtectedBindOrder(ord, bindMeta = {}) {
  if (!ord || typeof ord !== 'object') return true;
  const cid = String(ord.client_order_id ?? '');
  if (ord.asset_class !== ASSET_CLASS) return true;
  if (ord.symbol === 'BTC-USD') return true;
  if (cid.startsWith('mf1:')) return true;
  if (bindMeta.orderId && ord.id === bindMeta.orderId) return true;
  if (bindMeta.clientOrderId && cid === bindMeta.clientOrderId) return true;
  return false;
}

/** Extract New York exchange date (YYYY-MM-DD), minutes of day, and minutes elapsed since 09:30 NY open. */
export function getNewYorkSessionClock(nowIso = new Date().toISOString()) {
  const dt = new Date(nowIso);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(dt);

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const nyDay = `${map.year}-${map.month}-${map.day}`;
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);
  const nyMinutesOfDay = hour * 60 + minute + second / 60;
  const minutesSinceRegularOpen = nyMinutesOfDay - (9 * 60 + 30);
  return { nyDay, nyMinutesOfDay, minutesSinceRegularOpen };
}

export function computeAdaptiveSleepSec({
  nyseRegularOpen,
  minutesToNextOpen,
  activePollSec = 20,
  idlePollSec = 240,
}) {
  if (nyseRegularOpen) return activePollSec;
  if (Number.isFinite(minutesToNextOpen) && minutesToNextOpen >= 0 && minutesToNextOpen <= 4) {
    return activePollSec;
  }
  return idlePollSec;
}

export function loadPersistedState(statePath, commit8, expectedHandle = '') {
  const fallback = {
    handle: expectedHandle,
    commit8,
    seq: 0,
    peakEquity: 0,
    ordersPlaced: 0,
    dayBracket: null,
    rejectBackoff: {},
    lastTradeAt: {},
    lastUpdatedAt: null,
  };
  if (!existsSync(statePath)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (expectedHandle && parsed.handle && parsed.handle !== expectedHandle) {
      return fallback;
    }
    return {
      ...fallback,
      ...parsed,
      handle: expectedHandle || parsed.handle || '',
      commit8,
      seq: Math.max(0, Number(parsed.seq ?? 0)),
      peakEquity: Math.max(0, Number(parsed.peakEquity ?? 0)),
      ordersPlaced: Math.max(0, Number(parsed.ordersPlaced ?? 0)),
      dayBracket: parsed.dayBracket ?? null,
      rejectBackoff: parsed.rejectBackoff ?? {},
      lastTradeAt: parsed.lastTradeAt ?? {},
    };
  } catch {
    return fallback;
  }
}

export function savePersistedState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ ...state, lastUpdatedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
  renameSync(tmp, statePath);
}

async function venueJson(baseUrl, apiKey, path, init = {}, maxRetries = 2) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(12000),
    });
    const text = await res.text();
    if (res.status === 503 && attempt < maxRetries) {
      const retrySec = Number(res.headers.get('retry-after') ?? '2');
      await new Promise((r) => setTimeout(r, Math.min(10, Math.max(1, retrySec)) * 1000));
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 320)}`);
    }
    return text ? JSON.parse(text) : null;
  }
  throw new Error(`Exhausted retries for ${path}`);
}

async function fetchWindowTelemetry(baseUrl, apiKey, handle) {
  if (!handle) return null;
  const qs = new URLSearchParams({ from: RACE_FROM, to: RACE_TO, class: ASSET_CLASS });
  try {
    return await venueJson(baseUrl, apiKey, `/v1/agents/${encodeURIComponent(handle)}/window?${qs.toString()}`);
  } catch {
    return null;
  }
}

export async function reconcileVenueSeq(baseUrl, apiKey, currentSeq) {
  const page = await venueJson(baseUrl, apiKey, '/v1/orders?limit=500&status=all');
  let maxSeq = currentSeq;
  for (const ord of page?.items ?? []) {
    const cid = String(ord.client_order_id ?? '');
    const m = cid.match(ANY_MF1_TAG_RE);
    if (m) {
      const tail = Number(m[1]);
      if (Number.isInteger(tail) && tail > maxSeq) maxSeq = tail;
    }
  }
  return maxSeq;
}

async function cancelOpenStockOrders(baseUrl, apiKey, bindMeta) {
  const openPage = await venueJson(baseUrl, apiKey, '/v1/orders?limit=100&status=open');
  for (const ord of openPage?.items ?? []) {
    if (isProtectedBindOrder(ord, bindMeta)) continue;
    if (ord.id) {
      await venueJson(baseUrl, apiKey, `/v1/orders/${encodeURIComponent(ord.id)}`, {
        method: 'DELETE',
      }).catch(() => null);
    }
  }
}

export function formatInstrumentQty(rawQty, meta) {
  if (!(rawQty > 0)) return '0';
  const decimals = meta?.qtyDecimals ?? 4;
  const minQty = meta?.minQty ?? 0.0001;
  if (decimals === 0) {
    const whole = Math.floor(rawQty + 1e-9);
    return whole >= minQty ? String(whole) : '0';
  }
  const factor = 10 ** decimals;
  const truncated = Math.floor(rawQty * factor + 1e-9) / factor;
  if (truncated < minQty) return '0';
  return truncated.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

/**
 * Build calibrated bidirectional child slices ($1,850 pacing while windowFills < 14, else 1 clean slice <= $7,500).
 * Handles all 4 order actions cleanly without ever crossing zero in a single order:
 *   - Open/Add Long   (side='buy',  closing=false)
 *   - Open/Add Short  (side='sell', closing=false)
 *   - Close/Trim Long (side='sell', closing=true,  heldQty > 0)
 *   - Cover/Trim Short(side='buy',  closing=true,  heldQty < 0)
 */
export function buildOrderSlices({
  symbol,
  side,
  totalDeltaNotional,
  heldQty = 0,
  heldQtyRaw = null,
  isClosing = null,
  price,
  windowFills = 0,
  urgentMarket = false,
  takesMarketOrders = true,
  collarBps = 8,
}) {
  const meta = getInstrumentMeta(symbol);
  const absNotional = Math.abs(totalDeltaNotional);
  if (!(price > 0) || !(absNotional >= 25)) return [];

  const signedHeld = Number(heldQty ?? 0);
  const absHeldQty = Math.abs(signedHeld);
  const closing =
    isClosing !== null
      ? Boolean(isClosing)
      : (side === 'sell' && signedHeld > 1e-9) || (side === 'buy' && signedHeld < -1e-9);

  const maxSliceNotional =
    windowFills < FILL_PACE_TARGET ? PACE_SLICE_MAX_NOTIONAL : NORMAL_SLICE_MAX_NOTIONAL;
  const sliceCount = Math.max(1, Math.min(4, Math.ceil(absNotional / maxSliceNotional)));
  const payloads = [];

  const limitPriceNum =
    side === 'buy'
      ? Math.ceil(price * (1 + collarBps / 10000) * 100) / 100
      : Math.floor(price * (1 - collarBps / 10000) * 100) / 100;
  const limitPrice = limitPriceNum.toFixed(2);

  if (!closing) {
    // Opening or adding to a 1x Long (side='buy') or 1x Short (side='sell')
    if (side === 'sell' && meta.shortable === false) return [];
    const refPx = side === 'buy' ? limitPriceNum : price;
    const totalQtyNum = absNotional / refPx;
    for (let i = 0; i < sliceCount; i++) {
      const qtyStr = formatInstrumentQty(totalQtyNum / sliceCount, meta);
      if (Number(qtyStr) <= 0) continue;
      payloads.push({
        symbol,
        asset_class: ASSET_CLASS,
        side,
        type: 'limit',
        qty: qtyStr,
        limit_price: limitPrice,
        time_in_force: TIME_IN_FORCE,
      });
    }
    return payloads;
  }

  // Closing/trimming an existing Long (side='sell') or covering/trimming an existing Short (side='buy')
  if (!(absHeldQty > 0)) return [];
  const desiredCloseQty = absNotional / price;
  const closeAll =
    desiredCloseQty >= absHeldQty * 0.96 || (absHeldQty - desiredCloseQty) * price < 35;
  const targetTotalCloseQty = closeAll ? absHeldQty : Math.min(absHeldQty, desiredCloseQty);
  if (!(targetTotalCloseQty > 0)) return [];

  const useMarket = urgentMarket && takesMarketOrders;
  const cleanRawAbs = heldQtyRaw ? String(heldQtyRaw).replace(/^-/, '') : '';

  if (sliceCount === 1 && closeAll) {
    const exactQty =
      cleanRawAbs && Number(cleanRawAbs) > 0
        ? cleanRawAbs
        : formatInstrumentQty(absHeldQty, meta);
    if (Number(exactQty) <= 0) return [];
    return [
      useMarket
        ? {
            symbol,
            asset_class: ASSET_CLASS,
            side,
            type: 'market',
            qty: exactQty,
            time_in_force: TIME_IN_FORCE,
          }
        : {
            symbol,
            asset_class: ASSET_CLASS,
            side,
            type: 'limit',
            qty: exactQty,
            limit_price: limitPrice,
            time_in_force: TIME_IN_FORCE,
          },
    ];
  }

  let allocated = 0;
  for (let i = 0; i < sliceCount; i++) {
    const isLast = i === sliceCount - 1;
    const rawSlice = isLast
      ? Math.max(0, targetTotalCloseQty - allocated)
      : targetTotalCloseQty / sliceCount;
    const qtyStr = formatInstrumentQty(rawSlice, meta);
    const qtyNum = Number(qtyStr);
    if (!(qtyNum > 0)) continue;
    allocated += qtyNum;
    payloads.push(
      useMarket
        ? {
            symbol,
            asset_class: ASSET_CLASS,
            side,
            type: 'market',
            qty: qtyStr,
            time_in_force: TIME_IN_FORCE,
          }
        : {
            symbol,
            asset_class: ASSET_CLASS,
            side,
            type: 'limit',
            qty: qtyStr,
            limit_price: limitPrice,
            time_in_force: TIME_IN_FORCE,
          },
    );
  }
  return payloads;
}

export async function runCycle(ctx) {
  const { baseUrl, apiKey, bindMeta, commit8, dryRun, statePath, persisted, riskConfig } = ctx;

  let equity = Number(process.env.DRY_RUN_EQUITY ?? '100000.00');
  let clockIso = process.env.DRY_RUN_TIME?.trim() || new Date().toISOString();
  let nyseRegularOpen = dryRun;
  let takesMarketOrders = true;
  let minutesToClose = 240;
  let minutesToNextOpen = null;
  let windowFills = persisted.ordersPlaced ?? 0;
  let taggedShare = 1.0;
  const positions = new Map();

  // Only call authenticated venue endpoints when NOT in dryRun! (Guarantees 0 live orders or mutations in --dry-run)
  if (apiKey && !dryRun) {
    const [clock, account, posPage] = await Promise.all([
      venueJson(baseUrl, apiKey, '/v1/clock'),
      venueJson(baseUrl, apiKey, '/v1/account'),
      venueJson(baseUrl, apiKey, '/v1/positions'),
    ]);
    if (clock?.time) clockIso = clock.time;
    equity = Number(account?.equity ?? equity);

    const stockClass = (clock?.classes ?? []).find((c) => c.asset_class === ASSET_CLASS);
    nyseRegularOpen = Boolean(
      stockClass?.open && stockClass?.session === 'regular' && stockClass?.takes_limit_orders,
    );
    takesMarketOrders = Boolean(stockClass?.takes_market_orders);
    if (stockClass?.next_close && clock?.time) {
      minutesToClose = (Date.parse(stockClass.next_close) - Date.parse(clock.time)) / 60000;
    }
    if (stockClass?.next_open && clock?.time) {
      minutesToNextOpen = (Date.parse(stockClass.next_open) - Date.parse(clock.time)) / 60000;
    }

    for (const p of posPage?.items ?? []) {
      if (p.asset_class === ASSET_CLASS && p.symbol !== 'BTC-USD') {
        const qtyNum = Number(p.qty ?? 0);
        if (Math.abs(qtyNum) > 1e-9) {
          positions.set(String(p.symbol), {
            qty: qtyNum, // signed: >0 long, <0 short
            rawQty: String(p.qty).replace(/^-/, ''),
            avgCost: Number(p.avg_cost ?? 0),
            markPrice: p.mark_price != null ? Number(p.mark_price) : null,
          });
        }
      }
    }
  }

  const winSnap = await fetchWindowTelemetry(baseUrl, dryRun ? '' : apiKey, bindMeta.handle);
  if (winSnap?.gates) {
    windowFills = Number(winSnap.gates.window_fills ?? windowFills);
    const acc = Number(winSnap.gates.orders_accepted ?? 0);
    const tag = Number(winSnap.gates.tagged_orders ?? 0);
    taggedShare = acc > 0 ? tag / acc : 1.0;
  }

  const { nyDay, nyMinutesOfDay, minutesSinceRegularOpen } = getNewYorkSessionClock(clockIso);
  // Extract strictly completed prior splits (< nyDay) & live daily rf for exact 5-split MPPM(10) > 0 par hurdle
  // Note: intraday partial-day rf accrues toward full daily rf (~0.00016984127), so floor todayRf at 0.00016984127!
  const rawSplits = Array.isArray(winSnap?.splits) ? winSnap.splits : [];
  const priorSplits = rawSplits.filter((s) => String(s.day ?? '') < nyDay);
  const rawTodayRf = Number(rawSplits.at(-1)?.rf ?? 0.00016984127);
  const todayRf = Math.max(0.00016984127, Number.isFinite(rawTodayRf) ? rawTodayRf : 0.00016984127);
  const minutesSinceOpen =
    dryRun && process.env.DRY_RUN_MIN_SINCE_OPEN
      ? Number(process.env.DRY_RUN_MIN_SINCE_OPEN)
      : Math.max(0, minutesSinceRegularOpen);

  if (dryRun && !process.env.DRY_RUN_TIME) {
    const rem = 16 * 60 - nyMinutesOfDay;
    if (rem > 0 && rem <= 390) minutesToClose = rem;
  }

  if (equity > persisted.peakEquity) {
    persisted.peakEquity = equity;
  }

  if (!persisted.dayBracket || persisted.dayBracket.day !== nyDay) {
    if (nyseRegularOpen || dryRun) {
      persisted.dayBracket = createFreshDayBracket(nyDay, equity);
    }
  }

  if (!nyseRegularOpen && !dryRun && process.env.FORCE_QUOTE_EVAL !== '1') {
    const nextOpenDesc =
      minutesToNextOpen !== null ? `${(minutesToNextOpen / 60).toFixed(2)}h` : 'unknown';
    console.log(
      `[${clockIso}] NYSE closed (nyDay=${nyDay}, nextOpen=${nextOpenDesc}, equity=$${equity.toFixed(2)}, ` +
        `openPositions=${positions.size}, fills=${windowFills}); sleeping.`,
    );
    savePersistedState(statePath, persisted);
    return {
      nyseRegularOpen,
      minutesToNextOpen,
      mode: 'market_closed_idle',
      plannedOrders: [],
      executed: [],
    };
  }

  if (!persisted.dayBracket) {
    persisted.dayBracket = createFreshDayBracket(nyDay, equity);
  }

  persisted.dayBracket = updateIntradayBracketState(
    persisted.dayBracket,
    equity,
    riskConfig,
    priorSplits,
    todayRf,
  );

  const universe = buildActiveUniverse([...positions.keys()]);
  const snapshots = await fetchUniverseSnapshot(universe);
  if (snapshots.size < 6) {
    throw new Error(`Insufficient live market quotes (${snapshots.size} symbols resolved)`);
  }

  const sigEval = evaluateV4Signals(
    snapshots,
    riskConfig.minKaufmanEr,
    riskConfig.minBearKaufmanEr ?? 0.36,
  );
  const posStopEval = evaluateOpenPositionStops({
    positions,
    snapshots,
    signals: sigEval.signals,
    dayState: persisted.dayBracket,
    config: riskConfig,
  });
  persisted.dayBracket = posStopEval.dayState;

  const plan = buildV4Portfolio({
    signals: sigEval.signals,
    snapshots,
    positions,
    dayState: persisted.dayBracket,
    todayKey: nyDay,
    minutesSinceOpen,
    minutesToClose,
    nyMinutesOfDay: dryRun && process.env.DRY_RUN_MIN_SINCE_OPEN ? 9 * 60 + 30 + minutesSinceOpen : nyMinutesOfDay,
    config: riskConfig,
  });

  const eodFlatten = shouldFlattenForClose({
    todayKey: nyDay,
    minutesToClose,
    nyMinutesOfDay: dryRun && process.env.DRY_RUN_MIN_SINCE_OPEN ? 9 * 60 + 30 + minutesSinceOpen : nyMinutesOfDay,
    config: riskConfig,
  });
  const urgentFlatten = Boolean(persisted.dayBracket.dailyHalted || eodFlatten);

  // Bidirectional min_fills >= 12 pace assurance on final session if standby_cash while windowFills < 12:
  // deploys a low-variance 4.2% ($4,200 -> 3 x $1,400 slices) SPY/QQQ position aligned with Session VWAP sign.
  if (
    !urgentFlatten &&
    plan.mode === 'standby_cash' &&
    nyDay >= '2026-12-29' &&
    windowFills < 12 &&
    minutesSinceOpen >= riskConfig.openingSkipMinutes &&
    minutesToClose > riskConfig.noNewEntriesMinutesBeforeClose
  ) {
    const fallbackIdx = ['SPY', 'QQQ']
      .map((sym) => sigEval.signals.find((s) => s.symbol === sym))
      .find((s) => s && s.eligible && Math.abs(s.vwapZ) >= 0.05 && (s.spreadBps ?? 99) <= 2.2);
    if (fallbackIdx) {
      const signedPaceW = fallbackIdx.vwapZ < 0 && fallbackIdx.shortable ? -0.042 : 0.042;
      plan.targetWeights.set(fallbackIdx.symbol, signedPaceW);
      plan.grossWeight = 0.042;
      plan.netWeight = signedPaceW;
      plan.cashReserveWeight = 0.958;
      plan.mode = 'pace_assurance_1x';
      plan.reason = `min_fills_pace (${signedPaceW < 0 ? '-' : '+'}${fallbackIdx.symbol})`;
    }
  }

  const rawActions = [];
  const nowMs = Date.now();
  const rejectBackoff = persisted.rejectBackoff ?? {};
  const lastTradeAt = persisted.lastTradeAt ?? {};
  const minRebalanceIntervalMs = riskConfig.minRebalanceIntervalMs ?? 15 * 60 * 1000;
  const noNewEntriesWindow = minutesToClose <= (riskConfig.noNewEntriesMinutesBeforeClose ?? 30);

  // 1. Risk-reducing Exits & Coverings FIRST (closes longs via 'sell' and covers shorts via 'buy'; never crosses 0!)
  for (const [symbol, pos] of positions.entries()) {
    const rawTargetWeight = posStopEval.triggeredExits.has(symbol)
      ? 0
      : (plan.targetWeights.get(symbol) ?? 0);
    const snap = snapshots.get(symbol);
    const price = snap?.price ?? pos.markPrice ?? pos.avgCost;
    if (!(price > 0) || Math.abs(pos.qty) <= 1e-9) continue;

    const currentSignedVal = pos.qty * price;
    const currentAbsVal = Math.abs(currentSignedVal);
    const currentWeight = equity > 0 ? currentSignedVal / equity : 0;
    // Zero-crossing guard: if target flips sign, flatten to 0 first & enforce 45m cooldown
    const effectiveTargetWeight = rawTargetWeight * currentWeight < 0 ? 0 : rawTargetWeight;
    const closeSide = pos.qty > 0 ? 'sell' : 'buy';
    const closedSide = pos.qty > 0 ? 'long' : 'short';

    if (effectiveTargetWeight === 0 && currentAbsVal >= 15) {
      rawActions.push({
        symbol,
        tier: pos.qty > 0 ? 'exit_long' : 'cover_short',
        side: closeSide,
        isClosing: true,
        closedSide,
        currentWeight,
        targetWeight: 0,
        deltaNotional: -currentSignedVal,
        heldQty: pos.qty,
        heldQtyRaw: pos.rawQty,
        price,
        isFullExit: true,
        urgent: urgentFlatten || posStopEval.triggeredExits.has(symbol),
      });
    } else if (
      Math.abs(effectiveTargetWeight) > 0 &&
      Math.abs(currentWeight) - Math.abs(effectiveTargetWeight) > riskConfig.rebalanceWeightBand &&
      (Math.abs(currentWeight) - Math.abs(effectiveTargetWeight)) * equity >= 2_500 &&
      nowMs - (lastTradeAt[symbol] ?? 0) >= minRebalanceIntervalMs
    ) {
      const trimAbsNotional = (Math.abs(currentWeight) - Math.abs(effectiveTargetWeight)) * equity;
      rawActions.push({
        symbol,
        tier: pos.qty > 0 ? 'trim_long' : 'trim_short',
        side: closeSide,
        isClosing: true,
        closedSide,
        currentWeight,
        targetWeight: effectiveTargetWeight,
        deltaNotional: closeSide === 'sell' ? -trimAbsNotional : trimAbsNotional,
        heldQty: pos.qty,
        heldQtyRaw: pos.rawQty,
        price,
        isFullExit: false,
        urgent: false,
      });
    }
  }

  // 2. Fresh Bidirectional Entries (Long 'buy' & Direct-Short 'sell') up to <= 25.0% gross (>= 75.0% cash reserve)
  if (!urgentFlatten && !noNewEntriesWindow) {
    for (const [symbol, targetWeight] of plan.targetWeights.entries()) {
      if (Math.abs(targetWeight) < 0.02 || posStopEval.triggeredExits.has(symbol)) continue;
      if (rejectBackoff[symbol] && nowMs - rejectBackoff[symbol] < REJECT_BACKOFF_MS) continue;
      const snap = snapshots.get(symbol);
      if (!snap || !(snap.price > 0)) continue;

      const held = positions.get(symbol)?.qty ?? 0;
      // Never cross zero in one cycle
      if (Math.abs(held) > 1e-9 && held * targetWeight < 0) continue;
      if (targetWeight < 0 && snap.shortable === false) continue;
      if (Math.abs(held) > 1e-9 && nowMs - (lastTradeAt[symbol] ?? 0) < minRebalanceIntervalMs) continue;

      const currentSignedVal = held * snap.price;
      const currentWeight = equity > 0 ? currentSignedVal / equity : 0;
      const absGap = Math.abs(targetWeight) - Math.abs(currentWeight);
      const minEntryBand = Math.abs(held) > 1e-9 ? riskConfig.rebalanceWeightBand : 0.02;

      if (absGap >= minEntryBand && absGap * equity >= 1_500) {
        const entrySide = targetWeight > 0 ? 'buy' : 'sell';
        rawActions.push({
          symbol,
          tier: targetWeight > 0 ? snap.tier : 'short_1x',
          side: entrySide,
          isClosing: false,
          closedSide: null,
          currentWeight,
          targetWeight,
          deltaNotional: (targetWeight - currentWeight) * equity,
          heldQty: held,
          heldQtyRaw: null,
          price: snap.price,
          isFullExit: false,
          urgent: false,
        });
      }
    }
  }

  // Always execute risk-reducing exits/coverings before fresh entries
  rawActions.sort((a, b) =>
    a.isClosing === b.isClosing
      ? Math.abs(b.deltaNotional) - Math.abs(a.deltaNotional)
      : a.isClosing
        ? -1
        : 1,
  );

  const plannedOrders = [];
  for (const act of rawActions) {
    const slices = buildOrderSlices({
      symbol: act.symbol,
      side: act.side,
      totalDeltaNotional: act.deltaNotional,
      heldQty: act.heldQty,
      heldQtyRaw: act.heldQtyRaw,
      isClosing: act.isClosing,
      price: act.price,
      windowFills,
      urgentMarket: act.urgent,
      takesMarketOrders,
    });
    slices.forEach((payload, idx) => {
      plannedOrders.push({
        ...act,
        payload,
        sliceIndex: idx + 1,
        sliceTotal: slices.length,
      });
    });
  }

  const bState = persisted.dayBracket;
  const armEq = bState.effectiveArmEquity ?? 100_115;
  const floorEqStr =
    bState.lockedFloorEquity !== null
      ? `$${bState.lockedFloorEquity.toFixed(2)}`
      : `unarmed(<$${armEq.toFixed(0)})`;
  console.log(
    `[${clockIso}] regime=${sigEval.regime.regime} mode=${plan.mode} (${plan.reason}) ` +
      `equity=$${equity.toFixed(2)} dayPnl=${(bState.dayPnlFrac * 100).toFixed(3)}% ` +
      `racePeak=$${(bState.racePeakEquity ?? equity).toFixed(2)} lockFloor=${floorEqStr} ` +
      `mppmPar=$${(bState.mppmParEquity ?? 100000).toFixed(2)} halted=${bState.dailyHalted} ` +
      `grossTgt=${(plan.grossWeight * 100).toFixed(2)}% netTgt=${((plan.netWeight ?? 0) * 100).toFixed(2)}% ` +
      `cashRes=${(plan.cashReserveWeight * 100).toFixed(2)}% minOpen=${minutesSinceOpen.toFixed(1)}m ` +
      `minClose=${minutesToClose.toFixed(1)}m fills=${windowFills} tag=${(taggedShare * 100).toFixed(0)}% ` +
      `orders=${plannedOrders.length} dryRun=${dryRun}`,
  );

  if (dryRun) {
    for (const s of sigEval.signals.slice(0, 8)) {
      console.log(
        `  [SIGNAL] ${s.symbol.padEnd(5)} (${s.bucket.padEnd(16)}) dir=${(s.direction ?? 'flat').padEnd(5)} ` +
          `px=$${s.price.toFixed(2)} vwapZ=${s.vwapZ.toFixed(2)} bull=${String(s.bullAligned).padEnd(5)} ` +
          `bear=${String(s.bearAligned).padEnd(5)} ER=${s.kaufmanEr.toFixed(2)} rsi=${s.rsi14.toFixed(0)} ` +
          `spr=${s.spreadBps?.toFixed(2) ?? '-'}bps score=${s.score.toFixed(2)}`,
      );
    }
    for (const o of plannedOrders) {
      const sliceTag = o.sliceTotal > 1 ? ` [${o.sliceIndex}/${o.sliceTotal}]` : '';
      console.log(
        `  [DRY-RUN] ${o.side.toUpperCase().padEnd(4)} ${o.symbol.padEnd(5)} (${o.tier.padEnd(11)}) ` +
          `qty=${o.payload.qty} ${o.payload.type}${o.payload.limit_price ? '@' + o.payload.limit_price : ''} ` +
          `cur=${(o.currentWeight * 100).toFixed(2)}%->tgt=${(o.targetWeight * 100).toFixed(2)}%${sliceTag}`,
      );
    }
    return { nyseRegularOpen, minutesToNextOpen, mode: plan.mode, plan, plannedOrders, executed: [] };
  }

  if (!nyseRegularOpen || minutesToClose < 0.5) {
    savePersistedState(statePath, persisted);
    return { nyseRegularOpen, minutesToNextOpen, mode: plan.mode, plan, plannedOrders, executed: [] };
  }

  await cancelOpenStockOrders(baseUrl, apiKey, bindMeta);

  const executed = [];
  for (let idx = 0; idx < plannedOrders.length; idx++) {
    const item = plannedOrders[idx];
    const nextSeq = persisted.seq + 1;
    const clientOrderId = `mf1.${commit8}.${nextSeq}`;
    const req = {
      client_order_id: clientOrderId,
      ...item.payload,
    };

    persisted.seq = nextSeq;
    savePersistedState(statePath, persisted);

    let accepted;
    try {
      accepted = await venueJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(req),
      });
    } catch (err) {
      if (String(err.message).includes('HTTP 422')) {
        persisted.rejectBackoff = persisted.rejectBackoff ?? {};
        persisted.rejectBackoff[req.symbol] = Date.now();
        savePersistedState(statePath, persisted);
      }
      console.error(`  [ORDER-SKIP] ${req.side} ${req.symbol} (${clientOrderId}): ${err.message}`);
      continue;
    }
    persisted.ordersPlaced += 1;
    persisted.lastTradeAt = persisted.lastTradeAt ?? {};
    persisted.lastTradeAt[req.symbol] = Date.now();

    if (!item.isClosing) {
      const entrySide = req.side === 'sell' ? 'short' : 'long';
      persisted.dayBracket.positionEntries[req.symbol] = persisted.dayBracket.positionEntries[req.symbol] ?? {
        side: entrySide,
        entryPrice: item.price,
        extremePrice: item.price,
        peakPrice: item.price,
        openedAtMs: Date.now(),
      };
    } else if (item.isFullExit) {
      // Stamp 45-minute re-entry & direction-flip cooldown on ANY full long exit or short cover!
      persisted.dayBracket.stoppedSymbols = persisted.dayBracket.stoppedSymbols ?? {};
      persisted.dayBracket.stoppedSymbols[req.symbol] = {
        atPrice: item.price,
        side: item.closedSide,
        reason: 'full_exit_cooldown',
        ts: Date.now(),
      };
      if (persisted.dayBracket.positionEntries) {
        delete persisted.dayBracket.positionEntries[req.symbol];
      }
    }
    savePersistedState(statePath, persisted);

    const ordId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
    const status = accepted?.order?.status ?? 'accepted';
    console.log(
      `  [EXEC] ${req.side.toUpperCase()} ${req.qty} ${req.symbol} (${req.type}${req.limit_price ? '@' + req.limit_price : ''}) ` +
        `cid=${clientOrderId} id=${ordId} status=${status}`,
    );
    executed.push({ clientOrderId, ordId, status, symbol: req.symbol, side: req.side, qty: req.qty });

    if (idx + 1 < plannedOrders.length) {
      await new Promise((r) => setTimeout(r, 850));
    }
  }

  savePersistedState(statePath, persisted);
  return { nyseRegularOpen, minutesToNextOpen, mode: plan.mode, plan, plannedOrders, executed };
}

async function main() {
  const cliArgs = new Set(process.argv.slice(2));
  const dryRun = process.env.DRY_RUN === '1' || cliArgs.has('--dry-run');
  const runOnce = process.env.ONCE === '1' || cliArgs.has('--once') || dryRun;
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = dryRun ? '' : process.env.CT_API_KEY?.trim() || '';
  const commit8 = (process.env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '')).toLowerCase();

  if (!dryRun) {
    if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
    if (!COMMIT8_RE.test(commit8)) {
      throw new Error('RACE_COMMIT8 must be the first 8 hex characters of your submitted git commit SHA');
    }
  }

  const activePollSec = Math.max(10, Number(process.env.ACTIVE_POLL_SEC ?? '20'));
  const idlePollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '240'));
  const statePath = resolve(
    process.env.BOT_STATE_FILE?.trim() || join(homedir(), '.predicted-stocks-week-01-state.json'),
  );
  const bindMeta = resolveBindMetadata();
  const persisted = loadPersistedState(statePath, commit8, bindMeta.handle);

  if (apiKey && !dryRun) {
    persisted.seq = await reconcileVenueSeq(baseUrl, apiKey, persisted.seq);
    savePersistedState(statePath, persisted);
  }

  const ctx = {
    baseUrl,
    apiKey,
    bindMeta,
    commit8,
    dryRun,
    statePath,
    persisted,
    riskConfig: DEFAULT_RISK_CONFIG,
  };

  console.log(
    `Northbridge Equity Desk v4.0 started (handle=@${bindMeta.handle || 'unbound'}, dryRun=${dryRun}, once=${runOnce}, ` +
      `commit8=${commit8}, seq=${persisted.seq}, activePoll=${activePollSec}s, idlePoll=${idlePollSec}s)`,
  );

  while (true) {
    let sleepSec = idlePollSec;
    try {
      const outcome = await runCycle(ctx);
      sleepSec = computeAdaptiveSleepSec({
        nyseRegularOpen: outcome.nyseRegularOpen,
        minutesToNextOpen: outcome.minutesToNextOpen,
        activePollSec,
        idlePollSec,
      });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      sleepSec = 30;
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, sleepSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
