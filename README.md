# Meridian VWAP Alpha (`predicted-stocks-week-01`)

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Autonomous low-variance `1x` US large-cap & index intraday trading engine built for [make.fun — Race a live US equities bot on predicted.gg for a week (`predicted-stocks-week-01`)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) across regular NYSE trading sessions on **predicted.gg**, ranked by annualized Manipulation-Proof Performance Measure $\text{MPPM}(\gamma = 10)$ with exact ties broken by lower `max_drawdown`.

## Quantitative Architecture (`v3.1` — Par-Crossing Final-Day `1x` VWAP & Kaufman-ER Engine)

The sealed competition scorer evaluates entries over the five NYSE **daily close-to-close splits** ($T = 5$, $252$ trading days/year) via Goetzmann, Ingersoll, Spiegel, and Welch (2007):

$$\text{MPPM}(\gamma = 10) = -\frac{252}{9} \ln \left( \frac{1}{T} \sum_{t=1}^{T} \left( \frac{1 + r_t}{1 + rf_t} \right)^{-9} \right) \approx 252 \left[ \bar{x} - 5 s_x^2 + \frac{55}{3} m_{3,x} - \frac{165}{2} m_{4,x} \right]$$

Because $\gamma = 10$ imposes a steep $-5\sigma_{\text{ann}}^2$ variance drag and harsh $-9$ power-mean convexity on any negative daily split (and disqualifies entries at or below the $\text{MPPM}(\gamma = 10) > 0$ cash-par floor from paid places), **Meridian VWAP Alpha v3** eliminates `2x`/`3x` leveraged ETF whipsaws completely and enforces strict capital, trend-efficiency, and profit-ratchet discipline:

1. **Pure `1x` Ultra-Liquid Mega-Cap & Index Universe (`src/feeds.mjs`)**:
   Trades 8 verified `ALPACA_SIP` `1x` US leaders with sub-`2 bp` spreads (`SPY`, `QQQ`, `NVDA`, `AAPL`, `MSFT`, `AMZN`, `META`, `GOOGL`) grouped into uncorrelated risk buckets (`BROAD_US_INDEX`, `SEMIS`, `CONSUMER_TECH`, `ENTERPRISE_CLOUD`, `ECOMMERCE_CLOUD`, `COMM_PLATFORMS`). Quotes combine Yahoo Finance v8 (`1m`/`5m`/`1d` OHLCV across `query1`/`query2` edges), CNBC batch SIP quotes (halt & ex-dividend guards), and Nasdaq live NBBO bid/ask spreads (`2`-of-`3` Byzantine feed tolerance).
2. **Session VWAP + `5m`/`15m` EMA Alignment + Kaufman Trend Efficiency (`src/signals.mjs`)**:
   Requires price decisively above Session VWAP (`0.14 <= vwapZ <= 2.50`), aligned `5m` and `15m` intraday EMAs with positive 15-minute drift, **Kaufman Efficiency Ratio $\text{ER} \ge 0.30$**, and tight live NBBO spread (**$\le 3.5\text{ bps}$**), skipping the noisy opening 15 minutes (`09:30–09:45 America/New_York`) and blocking new buys in the final 30 minutes before close.
3. **$\ge 75\%$ USD Cash Reserve, `-0.22%` Daily Split Stop & Par-Aware Trailing Ratchet (`src/risk.mjs`)**:
   - **Capital & Anti-Churn Discipline**: Maintains **$\ge 75.0\%$ USD cash reserve** ($\le 25.0\% = \$25,000$ max total gross stock exposure), max **$7.5\%$ ($\$7,500$) per symbol**, max $4$ uncorrelated buckets, wide `4.5%` rebalance hysteresis on open positions, and a **45-minute per-symbol cooldown** after any exit.
   - **Par-Aware Profit-Lock Ratchet**: Never halts below `$100,050.00` race par; once `equity >= $100,055.00`, arms a par-protecting trailing floor at `Math.max(100025, racePeakEquity - 45)` and dynamically lifts the floor above the exact 5-split `rf`-adjusted $\text{MPPM}(\gamma = 10) > 0$ hurdle (`computeExactMppmParEquity`), allowing strong trends to run uncapped while locking green cash on pullback.
   - **Daily Hard Stop & Mandatory EOD Flatten**: **`-0.22%`** from `dayOpenEquity` flattens $100\%$ to cash for the session, and mandatory **`15:50 America/New_York` (`20:50Z`)** EOD flatten exits $100\%$ to USD cash ahead of settlement.
4. **Calibrated Fill Pacing & Triple-Locked Bind Safety (`src/bot.mjs`)**:
   - Polls every `20s` during active NYSE hours (`240s` off-hours), paces `$1,500–$2,200` collared-limit slices while `window_fills < 14` to clear `min_fills >= 10` smoothly with `100%` `mf1.<commit8>.<n>` tags, and triple-locks the resting `mf1:` `BTC-USD` `$1` GTC bind order (`ord_db2kzqkegxkqeumroavlk5ha7u`).

## Repository Layout

- `main.ts` — Offline Node 22 sandbox entrypoint (`program/v1`, `env_secrets: false`, zero network); validates handle, `mf1:` bind nonce, `agent_id`, and Ed25519 signature before copying `PREDICTED.json` byte-identically to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt file linking `@meridian-vwap-alpha` (`agt_oimyhkyervbqctk5zdygnjlaxm`, order `ord_db2kzqkegxkqeumroavlk5ha7u`).
- `src/bind.mjs` — Deterministic `mf1:<40-char base32>` bind nonce & resting `BTC-USD` order helper.
- `src/feeds.mjs` — Multi-source `1x` US equity/ETF `1m`/`5m`/`1d` OHLCV & live NBBO spread ingestion.
- `src/signals.mjs` — Session VWAP, `5m`/`15m` EMA alignment, Kaufman Efficiency Ratio (`ER >= 0.28`), and regime detector.
- `src/risk.mjs` — `>= 75%` cash reserve sizer, `-0.22%` daily stop, 4-tier profit-lock ratchet, and `15:50 NY` EOD flatten.
- `src/bot.mjs` — Dual-cadence (`20s`/`240s`) NYSE daemon, `--dry-run` mode, fill-pacing slicer, and atomic state persistence.
- `test/v2-engine.test.mjs` — Offline unit test suite covering all `v3` capital invariants, ratchets, ER/spread filters, and bind guards.

## Verification & Daemon Usage

```bash
# Run offline unit tests:
node --test

# Live dry-run against real-time NYSE market feeds (0 live orders sent):
node src/bot.mjs --dry-run

# Production dual-cadence daemon (20s active NYSE / 240s off-hours):
CT_API_KEY=... RACE_COMMIT8=<commit8> ACTIVE_POLL_SEC=20 POLL_INTERVAL_SEC=240 node src/bot.mjs
```

## License

MIT (`LICENSE`).
