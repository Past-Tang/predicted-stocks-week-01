// Multi-source 1x US large-cap & index market data engine (Node 22+, stdlib only).
// Strictly 1x unlevered equities & ETFs (zero 2x/3x leveraged ETF whipsaw exposure).
// Combines Yahoo Finance v8 1m/5m/1d OHLCV (query1 + query2 edge failover with 1d caching),
// CNBC Real-Time Batch SIP quotes (halt & ex-dividend guards), and Nasdaq live NBBO bid/ask spreads.

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Verified 1x ultra-liquid US mega-cap, broad index, and 1x inverse index universe on predicted.gg (ALPACA_SIP).
// All 8 core mega-caps & broad indices are verified shortable + easy_to_borrow on predicted.gg; SH & PSQ provide
// long-only 1x inverse index expression inside BROAD_US_INDEX (preventing simultaneous long/short index overlap).
export const V4_UNIVERSE = [
  // Broad 1x US Index ETFs (share BROAD_US_INDEX bucket so SPY, QQQ, SH, and PSQ never self-overlap)
  { symbol: 'SPY', tier: 'index', bucket: 'BROAD_US_INDEX', kind: 'etf', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.075 },
  { symbol: 'QQQ', tier: 'index', bucket: 'BROAD_US_INDEX', kind: 'etf', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.075 },
  // Top-6 Ultra-Liquid Tight-Spread (<2 bps) 1x Mega-Cap US Leaders (shortable: true, easy_to_borrow: true)
  { symbol: 'NVDA', tier: 'megacap', bucket: 'SEMIS', kind: 'stocks', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.070 },
  { symbol: 'AAPL', tier: 'megacap', bucket: 'CONSUMER_TECH', kind: 'stocks', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.075 },
  { symbol: 'MSFT', tier: 'megacap', bucket: 'ENTERPRISE_CLOUD', kind: 'stocks', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.075 },
  { symbol: 'AMZN', tier: 'megacap', bucket: 'ECOMMERCE_CLOUD', kind: 'stocks', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.070 },
  { symbol: 'META', tier: 'megacap', bucket: 'COMM_PLATFORMS', kind: 'stocks', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.068 },
  { symbol: 'GOOGL', tier: 'megacap', bucket: 'COMM_PLATFORMS', kind: 'stocks', shortable: true, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.070 },
  // 1x Unlevered Inverse Index ETFs (strictly long-only bearish index alternatives when ER >= 0.36)
  { symbol: 'SH', tier: 'inverse_1x', driver: 'SPY', bucket: 'BROAD_US_INDEX', kind: 'etf', shortable: false, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.065 },
  { symbol: 'PSQ', tier: 'inverse_1x', driver: 'QQQ', bucket: 'BROAD_US_INDEX', kind: 'etf', shortable: false, qtyDecimals: 4, minQty: 0.0001, maxWeight: 0.065 },
];

export const V3_UNIVERSE = V4_UNIVERSE;
export const DEFAULT_UNIVERSE = V4_UNIVERSE;

const BY_SYMBOL = new Map(V4_UNIVERSE.map((u) => [u.symbol, u]));

export function getInstrumentMeta(symbol) {
  if (BY_SYMBOL.has(symbol)) {
    return { ...BY_SYMBOL.get(symbol), role: 'tradeable' };
  }
  return {
    symbol,
    tier: 'legacy',
    bucket: `LEGACY_${symbol}`,
    kind: 'etf',
    shortable: false,
    qtyDecimals: 4,
    minQty: 0.0001,
    maxWeight: 0,
    role: 'legacy_held',
  };
}

export function buildActiveUniverse(extraHeldSymbols = []) {
  const list = V4_UNIVERSE.map((u) => ({ ...u, role: 'tradeable' }));
  const seen = new Set(list.map((u) => u.symbol));
  for (const sym of extraHeldSymbols) {
    if (sym && sym !== 'BTC-USD' && !seen.has(sym)) {
      seen.add(sym);
      list.push(getInstrumentMeta(sym));
    }
  }
  return list;
}

const DAILY_BAR_CACHE = new Map();
const DAILY_CACHE_TTL_MS = 15 * 60 * 1000;

function cleanNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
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

export async function fetchCnbcBatchQuotes(symbols) {
  const out = new Map();
  const equitySyms = symbols.filter((s) => s !== 'BTC-USD');
  if (!equitySyms.length) return out;
  const joined = equitySyms.map((s) => encodeURIComponent(s)).join('|');
  const url =
    `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol` +
    `?symbols=${joined}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=0&output=json&events=1`;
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

export async function fetchNasdaqQuote(symbol, kind = 'etf') {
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

export async function fetchUniverseSnapshot(universe = V3_UNIVERSE) {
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
        !isLegacyOnly ? fetchYahooChart(symbol, '1m', '1d').catch(() => null) : Promise.resolve(null),
        fetchNasdaqQuote(symbol, kind).catch(() => null),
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
