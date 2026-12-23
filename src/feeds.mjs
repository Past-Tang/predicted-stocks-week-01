// Multi-source US equity market data engine (Node 22+, stdlib only).
// Combines Yahoo Finance v8 historical + intraday OHLCV (query1 + query2 edge failover),
// CNBC Real-Time Batch SIP quotes (with halt & ex-dividend guards), and Nasdaq official
// real-time quote fallback into consensus snapshots for MPPM(gamma=10) execution.

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_UNIVERSE = [
  // Tier 0: Zero-variance T-bill / box-spread reserve carry (all post-Dec-2026 ex-div; eliminates rf cash drag)
  { symbol: 'SGOV', tier: 'reserve', kind: 'etf', maxWeight: 0.26 },
  { symbol: 'BIL', tier: 'reserve', kind: 'etf', maxWeight: 0.24 },
  { symbol: 'BOXX', tier: 'reserve', kind: 'etf', maxWeight: 0.22 },
  // Tier 1: Core low-vol, quality, broad index & orthogonal macro diversifiers
  { symbol: 'USMV', tier: 'core', kind: 'etf', maxWeight: 0.13 },
  { symbol: 'SPLV', tier: 'core', kind: 'etf', maxWeight: 0.11 },
  { symbol: 'QUAL', tier: 'core', kind: 'etf', maxWeight: 0.12 },
  { symbol: 'SPY', tier: 'core', kind: 'etf', maxWeight: 0.13 },
  { symbol: 'QQQ', tier: 'core', kind: 'etf', maxWeight: 0.11 },
  { symbol: 'GLD', tier: 'macro', kind: 'etf', maxWeight: 0.10 },
  { symbol: 'IEF', tier: 'macro', kind: 'etf', maxWeight: 0.09 },
  // Tier 2: Liquid Select Sector SPDRs
  { symbol: 'XLK', tier: 'sector', kind: 'etf', maxWeight: 0.08 },
  { symbol: 'XLF', tier: 'sector', kind: 'etf', maxWeight: 0.08 },
  { symbol: 'XLV', tier: 'sector', kind: 'etf', maxWeight: 0.08 },
  { symbol: 'XLP', tier: 'sector', kind: 'etf', maxWeight: 0.08 },
  // Tier 3: Tightest-spread mega-cap US equities (<1 bp NBBO spread)
  { symbol: 'AAPL', tier: 'equity', kind: 'stocks', maxWeight: 0.06 },
  { symbol: 'MSFT', tier: 'equity', kind: 'stocks', maxWeight: 0.06 },
  { symbol: 'NVDA', tier: 'equity', kind: 'stocks', maxWeight: 0.05 },
];

function cleanNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[$,%\s,+]/g, '');
    const n = Number(cleaned);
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

async function fetchJsonWithTimeout(url, timeoutMs = 7500, retries = 2) {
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
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/** Fetch Yahoo Finance v8 chart with automatic query1 -> query2 edge failover. */
export async function fetchYahooChart(symbol, interval = '1d', range = '2mo') {
  const encoded = encodeURIComponent(symbol);
  const hosts = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
  let lastErr = null;
  for (const host of hosts) {
    try {
      const url = `${host}/v8/finance/chart/${encoded}?interval=${interval}&range=${range}&includePrePost=false`;
      const payload = await fetchJsonWithTimeout(url, 7500);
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
          bars.push({
            ts: timestamps[i],
            open,
            high,
            low,
            close,
            volume,
          });
        }
      }
      return {
        metaPrice: cleanNum(result.meta?.regularMarketPrice),
        prevClose: cleanNum(result.meta?.chartPreviousClose ?? result.meta?.previousClose),
        regularMarketTime: result.meta?.regularMarketTime ?? null,
        bars,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Yahoo chart fetch failed for ${symbol}`);
}

/** Fetch real-time batch SIP quotes, halt flags, and ex-dividend flags from CNBC. */
export async function fetchCnbcBatchQuotes(symbols) {
  const out = new Map();
  if (!symbols.length) return out;
  const joined = symbols.map((s) => encodeURIComponent(s)).join('|');
  const url =
    `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol` +
    `?symbols=${joined}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
  const payload = await fetchJsonWithTimeout(url, 7500);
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

/** Fetch single-symbol official real-time quote from Nasdaq API (3rd independent source). */
export async function fetchNasdaqQuote(symbol, kind = 'etf') {
  const classes = kind === 'stocks' ? ['stocks', 'etf'] : ['etf', 'stocks'];
  for (const assetclass of classes) {
    try {
      const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=${assetclass}`;
      const payload = await fetchJsonWithTimeout(url, 6500);
      const p = cleanNum(payload?.data?.primaryData?.lastSalePrice);
      if (p !== null && p > 0) {
        return { price: p, source: `nasdaq:${assetclass}` };
      }
    } catch {
      // try alternate assetclass
    }
  }
  return null;
}

/** Fetch full multi-source market snapshot for all symbols in universe. */
export async function fetchUniverseSnapshot(universe = DEFAULT_UNIVERSE) {
  const symbols = universe.map((u) => u.symbol);
  const cnbcMap = await fetchCnbcBatchQuotes(symbols).catch(() => new Map());

  const snapshots = new Map();
  await Promise.all(
    universe.map(async (meta) => {
      const { symbol, kind } = meta;
      const [dailyRes, intraRes] = await Promise.all([
        fetchYahooChart(symbol, '1d', '3mo').catch(() => null),
        fetchYahooChart(symbol, '5m', '5d').catch(() => null),
      ]);

      const cnbc = cnbcMap.get(symbol) ?? null;
      const yahooPrice = intraRes?.metaPrice ?? dailyRes?.metaPrice ?? dailyRes?.bars?.at(-1)?.close ?? null;
      let nasdaq = null;
      // Query Nasdaq when either Yahoo or CNBC is missing or when they diverge by > 0.35%
      if (
        yahooPrice === null ||
        cnbc === null ||
        Math.abs(yahooPrice - cnbc.price) / Math.min(yahooPrice, cnbc.price) > 0.0035
      ) {
        nasdaq = await fetchNasdaqQuote(symbol, kind);
      }

      const candidates = [yahooPrice, cnbc?.price ?? null, nasdaq?.price ?? null].filter(
        (v) => Number.isFinite(v) && v > 0,
      );
      const consensusPrice = median(candidates);
      if (consensusPrice === null) return;

      const maxDev = candidates.reduce(
        (acc, p) => Math.max(acc, Math.abs(p - consensusPrice) / consensusPrice),
        0,
      );

      snapshots.set(symbol, {
        ...meta,
        price: consensusPrice,
        sources: {
          yahoo: yahooPrice,
          cnbc: cnbc?.price ?? null,
          nasdaq: nasdaq?.price ?? null,
        },
        sourceDiscrepancy: maxDev,
        halted: Boolean(cnbc?.halted),
        divExToday: Boolean(cnbc?.divExToday),
        dailyBars: dailyRes?.bars ?? [],
        intradayBars: intraRes?.bars ?? [],
      });
    }),
  );

  return snapshots;
}
