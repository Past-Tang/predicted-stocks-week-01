// Multi-source US equity & leveraged ETF market data engine (Node 22+, stdlib only).
// Combines Yahoo Finance v8 1m/5m/1d OHLCV (query1 + query2 edge failover with 1d caching),
// CNBC Real-Time Batch SIP quotes (with halt & ex-dividend guards), and Nasdaq official
// real-time NBBO bid/ask spread quotes for intraday MPPM(gamma=10) execution.

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Orthogonal Bull/Bear leveraged ETF pairs & underlying index/equity drivers on predicted.gg (ALPACA_SIP)
export const LEVERED_PAIRS = [
  {
    id: 'nasdaq100',
    driver: 'QQQ',
    driverKind: 'etf',
    bull: { symbol: 'TQQQ', leverage: 3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.50 },
    bear: { symbol: 'SQQQ', leverage: -3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.48 },
  },
  {
    id: 'semis',
    driver: 'SOXX',
    driverKind: 'etf',
    bull: { symbol: 'SOXL', leverage: 3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.48 },
    bear: { symbol: 'SOXS', leverage: -3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.45 },
  },
  {
    id: 'sp500',
    driver: 'SPY',
    driverKind: 'etf',
    bull: { symbol: 'SPXL', leverage: 3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.48 },
    altBull: { symbol: 'UPRO', leverage: 3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.48 },
    bear: { symbol: 'SPXS', leverage: -3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.45 },
    altBear: { symbol: 'SPXU', leverage: -3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.45 },
  },
  {
    id: 'smallcap',
    driver: 'IWM',
    driverKind: 'etf',
    bull: { symbol: 'TNA', leverage: 3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.38 },
    bear: { symbol: 'TZA', leverage: -3, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.36 },
  },
  {
    id: 'nvidia',
    driver: 'NVDA',
    driverKind: 'stocks',
    bull: { symbol: 'NVDL', leverage: 2, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.38 },
    bear: { symbol: 'NVD', leverage: -2, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.30 },
  },
  {
    id: 'btc_proxy',
    driver: 'MSTR',
    driverKind: 'stocks',
    leadSymbol: 'BTC-USD',
    bull: { symbol: 'BITX', leverage: 2, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.36 },
    altBull: { symbol: 'MSTU', leverage: 2, kind: 'etf', qtyDecimals: 0, minQty: 1, maxWeight: 0.34 },
    bear: { symbol: 'MSTZ', leverage: -2, kind: 'etf', qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.34 },
  },
];

// Known integer-share instruments on predicted.gg (min_qty = "1")
const INTEGER_QTY_SYMBOLS = new Set(['MSTU', 'SPYU']);

export function getInstrumentMeta(symbol) {
  for (const pair of LEVERED_PAIRS) {
    for (const leg of [pair.bull, pair.altBull, pair.bear, pair.altBear]) {
      if (leg && leg.symbol === symbol) {
        return {
          symbol: leg.symbol,
          pairId: pair.id,
          driver: pair.driver,
          leverage: leg.leverage,
          tier: leg.leverage > 0 ? 'levered_bull' : 'levered_bear',
          kind: leg.kind,
          qtyDecimals: INTEGER_QTY_SYMBOLS.has(leg.symbol) ? 0 : leg.qtyDecimals,
          minQty: INTEGER_QTY_SYMBOLS.has(leg.symbol) ? 1 : leg.minQty,
          maxWeight: leg.maxWeight,
        };
      }
    }
  }
  const isStock = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'MSTR', 'TSLA'].includes(symbol);
  return {
    symbol,
    pairId: 'legacy',
    driver: symbol,
    leverage: 1,
    tier: 'legacy',
    kind: isStock ? 'stocks' : 'etf',
    qtyDecimals: INTEGER_QTY_SYMBOLS.has(symbol) ? 0 : 4,
    minQty: INTEGER_QTY_SYMBOLS.has(symbol) ? 1 : 0.0001,
    maxWeight: 0,
  };
}

export function buildActiveUniverse(extraHeldSymbols = []) {
  const map = new Map();
  const add = (symbol, role, kind = 'etf', extra = {}) => {
    if (!symbol || map.has(symbol)) return;
    const base = getInstrumentMeta(symbol);
    map.set(symbol, { ...base, role, kind: kind || base.kind, ...extra });
  };

  for (const pair of LEVERED_PAIRS) {
    add(pair.driver, 'driver', pair.driverKind);
    if (pair.leadSymbol) add(pair.leadSymbol, 'crypto_lead', 'crypto');
    add(pair.bull.symbol, 'tradeable', pair.bull.kind);
    if (pair.altBull) add(pair.altBull.symbol, 'tradeable', pair.altBull.kind);
    add(pair.bear.symbol, 'tradeable', pair.bear.kind);
    if (pair.altBear) add(pair.altBear.symbol, 'tradeable', pair.altBear.kind);
  }
  for (const held of extraHeldSymbols) {
    if (held && held !== 'BTC-USD') {
      add(held, 'legacy_held', getInstrumentMeta(held).kind);
    }
  }
  return [...map.values()];
}

export const DEFAULT_UNIVERSE = buildActiveUniverse();

// 15-minute in-memory cache for daily OHLCV bars so 20s intraday loops stay lightweight
const DAILY_BAR_CACHE = new Map();
const DAILY_CACHE_TTL_MS = 15 * 60 * 1000;

function cleanNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    // Strip currency/commas/labels such as "$54.22 x 1200" -> take leading numeric token
    const match = val.replace(/[,$%\s+]/g, ' ').trim().match(/^-?[0-9]+(\.[0-9]+)?/);
    if (!match) return null;
    const n = Number(match[0]);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function median(values) {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : 0.5 * (valid[mid - 1] + valid[mid]);
}

async function fetchJsonWithTimeout(url, timeoutMs = 7000, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': USER_AGENT,
          accept: 'application/json, text/plain, */*',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`Transient HTTP ${res.status} for ${url}`);
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 220 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/** Fetch Yahoo Finance v8 chart with automatic query1 -> query2 edge failover. */
export async function fetchYahooChart(symbol, interval = '5m', range = '5d') {
  if (interval === '1d') {
    const cached = DAILY_BAR_CACHE.get(symbol);
    if (cached && Date.now() - cached.fetchedAt < DAILY_CACHE_TTL_MS) {
      return cached.data;
    }
  }
  const encoded = encodeURIComponent(symbol);
  const hosts = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
  let lastErr = null;
  for (const host of hosts) {
    try {
      const url = `${host}/v8/finance/chart/${encoded}?interval=${interval}&range=${range}&includePrePost=false`;
      const payload = await fetchJsonWithTimeout(url, 7000);
      const result = payload?.chart?.result?.[0];
      if (!result) throw new Error('missing chart.result[0]');
      const timestamps = result.timestamp ?? [];
      const q = result.indicators?.quote?.[0] ?? {};
      const bars = [];
      for (let i = 0; i < timestamps.length; i++) {
        const close = cleanNum(q.close?.[i]);
        const open = cleanNum(q.open?.[i]) ?? close;
        const high = cleanNum(q.high?.[i]) ?? close;
        const low = cleanNum(q.low?.[i]) ?? close;
        const volume = cleanNum(q.volume?.[i]) ?? 0;
        if (close !== null && close > 0) {
          bars.push({ ts: timestamps[i], open, high, low, close, volume });
        }
      }
      const data = {
        metaPrice: cleanNum(result.meta?.regularMarketPrice),
        prevClose: cleanNum(result.meta?.chartPreviousClose ?? result.meta?.previousClose),
        regularMarketTime: result.meta?.regularMarketTime ?? null,
        bars,
      };
      if (interval === '1d') {
        DAILY_BAR_CACHE.set(symbol, { fetchedAt: Date.now(), data });
      }
      return data;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Yahoo chart fetch failed for ${symbol}`);
}

/** Fetch real-time batch SIP quotes, halt flags, and ex-dividend flags from CNBC. */
export async function fetchCnbcBatchQuotes(symbols) {
  const out = new Map();
  const equitySyms = symbols.filter((s) => s !== 'BTC-USD');
  if (!equitySyms.length) return out;
  const joined = equitySyms.map((s) => encodeURIComponent(s)).join('|');
  const url =
    `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol` +
    `?symbols=${joined}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
  const payload = await fetchJsonWithTimeout(url, 7000);
  const items = payload?.FormattedQuoteResult?.FormattedQuote ?? [];
  const list = Array.isArray(items) ? items : [items];
  for (const item of list) {
    const sym = String(item?.symbol ?? '').trim();
    if (!sym) continue;
    const price = cleanNum(item?.last);
    if (price !== null && price > 0) {
      out.set(sym, {
        price,
        open: cleanNum(item?.open),
        high: cleanNum(item?.high),
        low: cleanNum(item?.low),
        prevClose: cleanNum(item?.previous_day_closing),
        volume: cleanNum(item?.volume),
        halted: String(item?.EventData?.is_halted ?? 'N').toUpperCase() === 'Y',
        divExToday: String(item?.EventData?.div_ex_date_today ?? 'N').toUpperCase() === 'Y',
      });
    }
  }
  return out;
}

/** Fetch single-symbol official real-time quote + live NBBO bid/ask spread from Nasdaq API. */
export async function fetchNasdaqQuote(symbol, kind = 'etf') {
  if (kind === 'crypto' || symbol === 'BTC-USD') return null;
  const classes = kind === 'stocks' ? ['stocks', 'etf'] : ['etf', 'stocks'];
  for (const assetclass of classes) {
    try {
      const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=${assetclass}`;
      const payload = await fetchJsonWithTimeout(url, 6000, 1);
      const pd = payload?.data?.primaryData;
      const p = cleanNum(pd?.lastSalePrice);
      const bid = cleanNum(pd?.bidPrice);
      const ask = cleanNum(pd?.askPrice);
      let spreadBps = null;
      if (bid !== null && ask !== null && bid > 0 && ask >= bid) {
        const mid = 0.5 * (bid + ask);
        spreadBps = ((ask - bid) / mid) * 10000;
      }
      if (p !== null && p > 0) {
        return { price: p, bid, ask, spreadBps, source: `nasdaq:${assetclass}` };
      }
    } catch {
      // try alternate assetclass
    }
  }
  return null;
}

/** Fetch full multi-source market snapshot (1m + 5m + 1d OHLCV, consensus price, and NBBO spread). */
export async function fetchUniverseSnapshot(universe = DEFAULT_UNIVERSE) {
  const symbols = universe.map((u) => u.symbol);
  const cnbcMap = await fetchCnbcBatchQuotes(symbols).catch(() => new Map());

  const snapshots = new Map();
  await Promise.all(
    universe.map(async (meta) => {
      const { symbol, kind, role } = meta;
      const isLegacyOnly = role === 'legacy_held';

      const [dailyRes, intra5mRes, intra1mRes, nasdaq] = await Promise.all([
        isLegacyOnly ? Promise.resolve(null) : fetchYahooChart(symbol, '1d', '2mo').catch(() => null),
        isLegacyOnly ? Promise.resolve(null) : fetchYahooChart(symbol, '5m', '5d').catch(() => null),
        role === 'driver' || role === 'tradeable'
          ? fetchYahooChart(symbol, '1m', '1d').catch(() => null)
          : Promise.resolve(null),
        role === 'tradeable' || isLegacyOnly
          ? fetchNasdaqQuote(symbol, kind).catch(() => null)
          : Promise.resolve(null),
      ]);

      const cnbc = cnbcMap.get(symbol) ?? null;
      const yahooPrice =
        intra1mRes?.metaPrice ??
        intra5mRes?.metaPrice ??
        dailyRes?.metaPrice ??
        intra1mRes?.bars?.at(-1)?.close ??
        intra5mRes?.bars?.at(-1)?.close ??
        null;

      const candidates = [yahooPrice, cnbc?.price ?? null, nasdaq?.price ?? null].filter(
        (v) => Number.isFinite(v) && v > 0,
      );
      const consensusPrice = median(candidates);
      if (consensusPrice === null) return;

      // 2-of-3 Byzantine agreement metric: distance between the two closest agreeing feeds
      // so one stale CDN edge cannot disqualify a real-time breakout confirmed by the other two feeds.
      let consensusDiscrepancy = 0;
      if (candidates.length >= 2) {
        const sorted = [...candidates].sort((a, b) => a - b);
        let minGap = Infinity;
        for (let i = 1; i < sorted.length; i++) {
          const gap = Math.abs(sorted[i] - sorted[i - 1]) / consensusPrice;
          if (gap < minGap) minGap = gap;
        }
        consensusDiscrepancy = Number.isFinite(minGap) ? minGap : 0;
      }

      // Estimate NBBO spread in bps (from Nasdaq live bid/ask when available, else conservative 1-cent tick floor)
      const fallbackTickSpreadBps = (0.01 / consensusPrice) * 10000;
      const spreadBps =
        nasdaq?.spreadBps !== null && nasdaq?.spreadBps !== undefined
          ? nasdaq.spreadBps
          : fallbackTickSpreadBps;

      snapshots.set(symbol, {
        ...meta,
        price: consensusPrice,
        prevClose: cnbc?.prevClose ?? intra5mRes?.prevClose ?? dailyRes?.prevClose ?? consensusPrice,
        bid: nasdaq?.bid ?? null,
        ask: nasdaq?.ask ?? null,
        spreadBps,
        sources: {
          yahoo: yahooPrice,
          cnbc: cnbc?.price ?? null,
          nasdaq: nasdaq?.price ?? null,
        },
        sourceDiscrepancy: consensusDiscrepancy,
        halted: Boolean(cnbc?.halted),
        divExToday: Boolean(cnbc?.divExToday),
        dailyBars: dailyRes?.bars ?? [],
        intradayBars: intra5mRes?.bars ?? [],
        minuteBars: intra1mRes?.bars ?? [],
      });
    }),
  );

  return snapshots;
}
