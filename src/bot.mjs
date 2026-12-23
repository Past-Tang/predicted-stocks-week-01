// Live US equities trading daemon for predicted-stocks-week-01 (Node 22+, stdlib only).
// Executes volatility-targeted MPPM(gamma=10) rebalancing across regular NYSE sessions,
// persists monotonic mf1.<commit8>.<n> order counters outside the repository, reconciles
// venue orders on cold start, and supports DRY_RUN=1 live market simulation.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_UNIVERSE, fetchUniverseSnapshot } from './feeds.mjs';
import { evaluateUniverseSignals } from './signals.mjs';
import { buildTargetPortfolio, DEFAULT_RISK_CONFIG } from './risk.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const RACE_FROM = '2026-12-23T04:13:00Z';
const RACE_TO = '2026-12-30T22:13:00Z';
const TWAP_CHILD_MAX_NOTIONAL = 14_000;

function resolveBoundHandle() {
  const envHandle = process.env.PREDICTED_AGENT_HANDLE?.trim();
  if (envHandle) return envHandle;
  try {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const bindDoc = JSON.parse(readFileSync(join(repoRoot, 'PREDICTED.json'), 'utf8'));
    if (typeof bindDoc?.handle === 'string' && bindDoc.handle.trim()) {
      return bindDoc.handle.trim();
    }
  } catch {
    // optional fallback
  }
  return '';
}

function loadPersistedState(statePath, commit8) {
  const fallback = {
    commit8,
    seq: 0,
    peakEquity: 0,
    currentDay: '',
    dayOpenEquity: 0,
    ordersPlaced: 0,
    lastUpdatedAt: null,
  };
  if (!existsSync(statePath)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (parsed.commit8 && parsed.commit8 !== commit8) {
      return { ...fallback, peakEquity: Number(parsed.peakEquity ?? 0) };
    }
    return {
      ...fallback,
      ...parsed,
      commit8,
      seq: Math.max(0, Number(parsed.seq ?? 0)),
      peakEquity: Math.max(0, Number(parsed.peakEquity ?? 0)),
      dayOpenEquity: Math.max(0, Number(parsed.dayOpenEquity ?? 0)),
    };
  } catch {
    return fallback;
  }
}

function savePersistedState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  const payload = {
    ...state,
    lastUpdatedAt: new Date().toISOString(),
  };
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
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
    // Retry idempotently on 503 signing_unavailable (receipt key rotation) or transient DB unavailability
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

/** Query signed competition window snapshot for live daily rf and hard-gate counters. */
async function fetchWindowTelemetry(baseUrl, apiKey, handle) {
  if (!handle) return null;
  const qs = new URLSearchParams({ from: RACE_FROM, to: RACE_TO, class: ASSET_CLASS });
  try {
    return await venueJson(baseUrl, apiKey, `/v1/agents/${encodeURIComponent(handle)}/window?${qs.toString()}`);
  } catch {
    return null;
  }
}

/** Reconcile monotonic mf1.<commit8>.<n> sequence counter against venue order history. */
async function reconcileVenueSeq(baseUrl, apiKey, commit8, currentSeq) {
  const page = await venueJson(baseUrl, apiKey, '/v1/orders?limit=200&status=all');
  const prefix = `mf1.${commit8}.`;
  let maxSeq = currentSeq;
  for (const ord of page?.items ?? []) {
    const cid = String(ord.client_order_id ?? '');
    if (cid.startsWith(prefix)) {
      const tail = Number(cid.slice(prefix.length));
      if (Number.isInteger(tail) && tail > maxSeq) maxSeq = tail;
    }
  }
  return maxSeq;
}

/** Cancel any lingering open stock orders before submitting fresh rebalance slices. */
async function cancelOpenStockOrders(baseUrl, apiKey) {
  const openPage = await venueJson(baseUrl, apiKey, '/v1/orders?limit=100&status=open');
  for (const ord of openPage?.items ?? []) {
    if (ord.asset_class === ASSET_CLASS && ord.id) {
      await venueJson(baseUrl, apiKey, `/v1/orders/${encodeURIComponent(ord.id)}`, {
        method: 'DELETE',
      }).catch(() => null);
    }
  }
}

function buildCollaredOrder({ clientOrderId, symbol, side, deltaNotional, heldQty, price, collarBps = 25 }) {
  if (side === 'buy') {
    const limitPrice = (Math.ceil(price * (1 + collarBps / 10000) * 100) / 100).toFixed(2);
    const rawQty = deltaNotional / Number(limitPrice);
    const qty = rawQty.toFixed(4);
    if (Number(qty) <= 0) return null;
    return {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side: 'buy',
      type: 'limit',
      qty,
      limit_price: limitPrice,
      time_in_force: TIME_IN_FORCE,
    };
  }

  const desiredSellQty = Math.abs(deltaNotional) / price;
  const closeAll = desiredSellQty >= heldQty * 0.96 || (heldQty - desiredSellQty) * price < 25;
  const sellQty = closeAll ? heldQty : Math.min(heldQty, Number(desiredSellQty.toFixed(4)));
  if (!(sellQty > 0)) return null;

  if (closeAll) {
    return {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side: 'sell',
      type: 'market',
      qty: String(sellQty),
      time_in_force: TIME_IN_FORCE,
    };
  }

  const limitPrice = (Math.floor(price * (1 - collarBps / 10000) * 100) / 100).toFixed(2);
  return {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side: 'sell',
    type: 'limit',
    qty: sellQty.toFixed(4),
    limit_price: limitPrice,
    time_in_force: TIME_IN_FORCE,
  };
}

export async function runCycle(ctx) {
  const { baseUrl, apiKey, handle, commit8, dryRun, statePath, persisted, universe, riskConfig } = ctx;

  let equity = Number(process.env.DRY_RUN_EQUITY ?? '100000');
  let dailyRf = 0.00017;
  let nyseRegularOpen = true;
  let minutesToClose = 180;
  let windowFills = persisted.ordersPlaced ?? 0;
  let taggedShare = 1.0;
  const positions = new Map();

  const winSnap = await fetchWindowTelemetry(baseUrl, apiKey, handle);
  if (winSnap) {
    const latestRf = Number(winSnap.splits?.at(-1)?.rf ?? NaN);
    if (Number.isFinite(latestRf) && latestRf >= 0) {
      dailyRf = latestRf > 0.00005 ? latestRf : 0.00017;
    }
    if (winSnap.gates) {
      windowFills = Number(winSnap.gates.window_fills ?? windowFills);
      const acc = Number(winSnap.gates.orders_accepted ?? 0);
      const tag = Number(winSnap.gates.tagged_orders ?? 0);
      taggedShare = acc > 0 ? tag / acc : 1.0;
    }
  }

  if (apiKey) {
    const [clock, account, posPage] = await Promise.all([
      venueJson(baseUrl, apiKey, '/v1/clock'),
      venueJson(baseUrl, apiKey, '/v1/account'),
      venueJson(baseUrl, apiKey, '/v1/positions'),
    ]);
    equity = Number(account?.equity ?? 100000);
    const stockClass = (clock?.classes ?? []).find((c) => c.asset_class === 'stock');
    nyseRegularOpen = Boolean(
      stockClass?.open && stockClass?.session === 'regular' && stockClass?.takes_limit_orders,
    );
    if (stockClass?.next_close && clock?.time) {
      minutesToClose = (Date.parse(stockClass.next_close) - Date.parse(clock.time)) / 60000;
    }
    for (const p of posPage?.items ?? []) {
      if (p.asset_class === ASSET_CLASS) {
        positions.set(String(p.symbol), {
          qty: Number(p.qty ?? 0),
          markPrice: p.mark_price != null ? Number(p.mark_price) : null,
        });
      }
    }
  }

  const todayKey = new Date().toISOString().slice(0, 10);
  if (persisted.currentDay !== todayKey || !(persisted.dayOpenEquity > 0)) {
    persisted.currentDay = todayKey;
    persisted.dayOpenEquity = equity;
  }
  if (equity > persisted.peakEquity) {
    persisted.peakEquity = equity;
  }

  const snapshots = await fetchUniverseSnapshot(universe);
  if (snapshots.size < 6) {
    throw new Error(`Insufficient live market quotes (${snapshots.size} symbols resolved)`);
  }

  const { regime, signals } = evaluateUniverseSignals(snapshots, dailyRf);
  const plan = buildTargetPortfolio({
    signals,
    snapshots,
    regime,
    equity,
    peakEquity: persisted.peakEquity,
    dayOpenEquity: persisted.dayOpenEquity,
    dailyRf,
    config: riskConfig,
  });

  // Tighten active deadband slightly while window_fills < 12 so the >=10 fills gate is cleared early
  const effectiveActiveBand =
    windowFills < 12 ? Math.min(riskConfig.activeRebalanceBand, 0.006) : riskConfig.activeRebalanceBand;

  // Construct cost-aware rebalance trades with TWAP child-slicing above $14,000 notional
  const plannedOrders = [];
  for (const meta of universe) {
    const { symbol, tier } = meta;
    const snap = snapshots.get(symbol);
    if (!snap) continue;
    const targetWeight = plan.targetWeights.get(symbol) ?? 0;
    const held = positions.get(symbol)?.qty ?? 0;
    const currentVal = held * snap.price;
    const currentWeight = equity > 0 ? currentVal / equity : 0;
    const weightDiff = targetWeight - currentWeight;

    const band = tier === 'reserve' ? riskConfig.reserveRebalanceBand : effectiveActiveBand;
    const shouldTrade =
      (targetWeight === 0 && held > 0 && currentVal >= 15) ||
      (Math.abs(weightDiff) >= band && Math.abs(weightDiff * equity) >= 150);

    if (!shouldTrade) continue;
    const totalDelta = weightDiff * equity;
    const slices =
      weightDiff > 0 && Math.abs(totalDelta) > TWAP_CHILD_MAX_NOTIONAL
        ? Math.min(2, Math.ceil(Math.abs(totalDelta) / TWAP_CHILD_MAX_NOTIONAL))
        : 1;
    for (let s = 0; s < slices; s++) {
      plannedOrders.push({
        symbol,
        tier,
        side: weightDiff > 0 ? 'buy' : 'sell',
        targetWeight,
        currentWeight,
        deltaNotional: totalDelta / slices,
        heldQty: held,
        price: snap.price,
        sliceIndex: s + 1,
        sliceTotal: slices,
      });
    }
  }

  // Sells before buys so cash & buying power stay clean
  plannedOrders.sort((a, b) =>
    a.side === b.side ? Math.abs(b.deltaNotional) - Math.abs(a.deltaNotional) : a.side === 'sell' ? -1 : 1,
  );

  console.log(
    `[${new Date().toISOString()}] regime=${regime.regime} breadth=${(regime.breadth * 100).toFixed(0)}% ` +
      `volStress=${regime.volStress.toFixed(2)} rf=${(dailyRf * 10000).toFixed(2)}bps/d equity=$${equity.toFixed(2)} ` +
      `active=${(plan.activeWeightSum * 100).toFixed(1)}% reserve=${(plan.reserveWeightSum * 100).toFixed(1)}% ` +
      `cash=${(plan.cashWeight * 100).toFixed(1)}% estVol=${(plan.estPortfolioAnnVol * 100).toFixed(2)}% ` +
      `projMPPM10=${(plan.projectedMppm10 * 100).toFixed(2)}% fills=${windowFills} tagShare=${(taggedShare * 100).toFixed(0)}% ` +
      `orders=${plannedOrders.length} dryRun=${dryRun}`,
  );

  if (dryRun) {
    for (const o of plannedOrders) {
      const sliceTag = o.sliceTotal > 1 ? ` [${o.sliceIndex}/${o.sliceTotal}]` : '';
      console.log(
        `  [DRY-RUN] ${o.side.toUpperCase().padEnd(4)} ${o.symbol.padEnd(5)} (${o.tier.padEnd(7)}) ` +
          `px=$${o.price.toFixed(2)} cur=${(o.currentWeight * 100).toFixed(2)}% -> tgt=${(o.targetWeight * 100).toFixed(2)}% ` +
          `delta=$${o.deltaNotional.toFixed(2)}${sliceTag}`,
      );
    }
    return { regime, plan, plannedOrders, executed: [] };
  }

  if (!nyseRegularOpen || minutesToClose < 3) {
    console.log(
      `[${new Date().toISOString()}] NYSE regular session inactive or closing soon (open=${nyseRegularOpen}, minToClose=${minutesToClose.toFixed(1)}); holding.`,
    );
    savePersistedState(statePath, persisted);
    return { regime, plan, plannedOrders, executed: [] };
  }

  await cancelOpenStockOrders(baseUrl, apiKey);

  const executed = [];
  for (let idx = 0; idx < plannedOrders.length; idx++) {
    const item = plannedOrders[idx];
    const nextSeq = persisted.seq + 1;
    const clientOrderId = `mf1.${commit8}.${nextSeq}`;
    const req = buildCollaredOrder({
      clientOrderId,
      symbol: item.symbol,
      side: item.side,
      deltaNotional: item.deltaNotional,
      heldQty: item.heldQty,
      price: item.price,
    });
    if (!req) continue;

    persisted.seq = nextSeq;
    savePersistedState(statePath, persisted);

    const accepted = await venueJson(baseUrl, apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    persisted.ordersPlaced += 1;
    savePersistedState(statePath, persisted);

    const ordId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
    const status = accepted?.order?.status ?? 'accepted';
    console.log(
      `  [EXEC] ${req.side.toUpperCase()} ${req.qty} ${req.symbol} (${req.type}${req.limit_price ? '@' + req.limit_price : ''}) ` +
        `cid=${clientOrderId} id=${ordId} status=${status}`,
    );
    executed.push({ clientOrderId, ordId, status, symbol: req.symbol, side: req.side, qty: req.qty });

    if (item.sliceTotal > 1 && idx + 1 < plannedOrders.length) {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  return { regime, plan, plannedOrders, executed };
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const runOnce = process.env.ONCE === '1' || dryRun;
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  const commit8 = (process.env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '')).toLowerCase();

  if (!dryRun) {
    if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
    if (!COMMIT8_RE.test(commit8)) {
      throw new Error('RACE_COMMIT8 must be the first 8 hex characters of your submitted git commit SHA');
    }
  }

  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '240'));
  const statePath = resolve(
    process.env.BOT_STATE_FILE?.trim() || join(homedir(), '.predicted-stocks-week-01-state.json'),
  );
  const persisted = loadPersistedState(statePath, commit8);

  if (apiKey && !dryRun) {
    persisted.seq = await reconcileVenueSeq(baseUrl, apiKey, commit8, persisted.seq);
    savePersistedState(statePath, persisted);
  }

  const handle = resolveBoundHandle();
  const ctx = {
    baseUrl,
    apiKey,
    handle,
    commit8,
    dryRun,
    statePath,
    persisted,
    universe: DEFAULT_UNIVERSE,
    riskConfig: DEFAULT_RISK_CONFIG,
  };

  console.log(
    `Meridian Equity Alpha started (handle=@${handle || 'unbound'}, dryRun=${dryRun}, once=${runOnce}, commit8=${commit8}, seq=${persisted.seq}, poll=${pollSec}s)`,
  );

  while (true) {
    try {
      await runCycle(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
