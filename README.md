# Meridian Equity Alpha (`predicted-stocks-week-01`)

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Autonomous intraday US equities trading engine built for [make.fun — Race a live US equities bot on predicted.gg for a week (`predicted-stocks-week-01`)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) across five regular NYSE trading sessions on **predicted.gg**, ranked by annualized Manipulation-Proof Performance Measure $\text{MPPM}(\gamma = 10)$ with exact ties broken by lower `max_drawdown`.

## Quantitative Architecture (`v2` — Intraday Levered Opening-Range + VWAP Bracket Engine)

The sealed competition scorer evaluates entries over the five NYSE **daily close-to-close splits** ($T = 5$, $252$ trading days/year) via Goetzmann, Ingersoll, Spiegel, and Welch (2007):

$$\text{MPPM}(\gamma = 10) = -\frac{252}{9} \ln \left( \frac{1}{T} \sum_{t=1}^{T} \left( \frac{1 + r_t}{1 + rf_t} \right)^{-9} \right) \approx 252 \left[ \bar{x} - 5 s_x^2 + \frac{55}{3} m_{3,x} - \frac{165}{2} m_{4,x} \right]$$

Because both $\text{MPPM}(\gamma = 10)$ and `AgentWindowSummary.max_drawdown` depend strictly on **daily close-to-close returns** $r_t = (\text{close\_equity}_t / \text{open\_equity}_t) - 1$, intraday skewness shaping dominates passive overnight holding: truncating negative intraday excursions via a tight daily stop-loss while locking positive intraday momentum bursts into cash before the closing bell produces positively skewed daily splits ($m_{3,x} > 0$, zero overnight gap exposure, and near-zero daily-close `max_drawdown`).

1. **Symmetric Bull / Bear Leveraged ETF Pair Universe (`src/feeds.mjs`)**:
   Monitors 6 orthogonal underlying drivers (`QQQ`, `SOXX`, `SPY`, `IWM`, `NVDA`, and `MSTR` + 24/7 `BTC-USD` lead) mapped to ultra-liquid `ALPACA_SIP` leveraged Bull (`TQQQ`, `SOXL`, `SPXL`, `TNA`, `NVDL`, `BITX`/`MSTU`) and Bear (`SQQQ`, `SOXS`, `SPXS`, `TZA`, `NVD`, `MSTZ`) ETFs. Combines Yahoo Finance v8 (`1m`, `5m`, and cached `1d` OHLCV across `query1`/`query2` edges), CNBC Real-Time Batch SIP quotes (halt & ex-dividend guards), and Nasdaq live NBBO bid/ask quotes (`<= 35 bps` entry spread filter).
2. **12-Minute Opening-Range Breakout (ORB) + Session VWAP Alignment (`src/signals.mjs`)**:
   Observes the `09:30–09:42 EST` Opening Range before entering new levered positions, then ranks directional Bull/Bear breakouts confirmed by Session VWAP distance, 5m/15m EMA slope, Yang-Zhang (2000) OHLC volatility normalization, and cross-index tape breadth.
3. **4-Tier Monotonic Profit-Lock Ratchet & `-0.95%` Hard Daily Stop (`src/risk.mjs`)**:
   - **Hard Daily Stop-Loss (`-0.95%` vs `dayOpenEquity`)**: Immediately flattens 100% to USD cash for the session, preventing `-9` power-mean left-tail blowups.
   - **Tiered Intraday Profit-Lock Ratchet**: Arms at `+1.30%` (locks `+0.75%` floor), `+2.40%` (trails `peak - 0.55%`), `+3.60%` (trails `peak - 0.45%`), and `+5.20%` (locks full daily target into cash).
   - **Per-Position Stop & Churn Control**: Cuts individual laggards at `-1.80%` from entry or VWAP breakdown (`max 2` re-entries/day).
4. **Adaptive Dual-Cadence Daemon, Legacy Unwind & Dynamic EOD Flatten (`src/bot.mjs`)**:
   - Polls every **`20s`** during active NYSE regular hours (and pre-open countdown) and **`240s`** off-hours/weekends/holidays (skipping external quote scraping while closed).
   - Dynamically reads `/v1/clock.next_close` to unwind legacy `1x`/T-bill holdings after `14:31Z` (triple-guarded so the resting `BTC-USD` `$1` GTC bind order is never touched) and flattens 100% to USD cash `10m` before close (`15m` on `2026-12-30` ahead of the deadline), TWAP-slicing orders `<= $11,500` with integer-share awareness (`MSTU` `min_qty=1`) and global monotonic `mf1.<commit8>.<seq>` persistence.

## Repository Layout

- `main.ts` — Offline Node 22 sandbox entrypoint (`program/v1`, `env_secrets: false`, zero network); copies root `PREDICTED.json` byte-identically to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt file linking `@meridian-equity-alpha` (`ord_foef2ovcbujrg76fshhe5qokgy`, resting `BTC-USD` `$1.00` GTC buy).
- `src/bind.mjs` — Deterministic `mf1:<40-char base32>` bind nonce & order helper.
- `src/feeds.mjs` — Multi-source 1m/5m/1d OHLCV & live NBBO bid/ask spread ingestion across leveraged Bull/Bear pairs.
- `src/signals.mjs` — 12-minute Opening-Range Breakout, Session VWAP, Yang-Zhang volatility, and tape-breadth alpha engine.
- `src/risk.mjs` — `-0.95%` daily stop, 4-tier profit-lock ratchet, per-position stop, and conviction-weighted sizer.
- `src/bot.mjs` — Dual-cadence (`20s`/`240s`) NYSE daemon, legacy unwind, TWAP slicer, and atomic state persistence.
- `test/v2-engine.test.mjs` — Offline unit test suite covering bracket ratchets, bind protection, `seq` rotation, and sizing.

## Verification & Daemon Usage

```bash
# Run offline unit tests:
npm test

# Live dry-run against real-time market feeds (no orders sent):
DRY_RUN=1 ONCE=1 node src/bot.mjs

# Production dual-cadence daemon (20s active NYSE / 240s off-hours):
CT_API_KEY=... RACE_COMMIT8=<commit8> ACTIVE_POLL_SEC=20 POLL_INTERVAL_SEC=240 node src/bot.mjs
```

## License

MIT (`LICENSE`).
