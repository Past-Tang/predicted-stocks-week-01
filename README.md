# Meridian VWAP Alpha (`predicted-stocks-week-01`)

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Autonomous low-variance `1x` US large-cap & index intraday trading engine built for [make.fun — Race a live US equities bot on predicted.gg for a week (`predicted-stocks-week-01`)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) across regular NYSE trading sessions on **predicted.gg**, ranked by annualized Manipulation-Proof Performance Measure $\text{MPPM}(\gamma = 10)$ with exact ties broken by lower `max_drawdown`.

## Quantitative Architecture (`v3` — Low-Variance `1x` Intraday VWAP & Kaufman Efficiency Engine)

The sealed competition scorer evaluates entries over the five NYSE **daily close-to-close splits** ($T = 5$, $252$ trading days/year) via Goetzmann, Ingersoll, Spiegel, and Welch (2007):

$$\text{MPPM}(\gamma = 10) = -\frac{252}{9} \ln \left( \frac{1}{T} \sum_{t=1}^{T} \left( \frac{1 + r_t}{1 + rf_t} \right)^{-9} \right) \approx 252 \left[ \bar{x} - 5 s_x^2 + \frac{55}{3} m_{3,x} - \frac{165}{2} m_{4,x} \right]$$

Because $\gamma = 10$ imposes a steep $-5\sigma_{\text{ann}}^2$ variance drag and harsh $-9$ power-mean convexity on any negative daily split (and disqualifies entries at or below the $\text{MPPM}(\gamma = 10) > 0$ cash-par floor from paid places), **Meridian VWAP Alpha v3** eliminates `2x`/`3x` leveraged ETF whipsaws completely and enforces strict capital, trend-efficiency, and profit-ratchet discipline:

1. **Pure `1x` Unlevered Large-Cap & Index Universe (`src/feeds.mjs`)**:
   Trades 13 verified `ALPACA_SIP` `1x` US equities and ETFs organized into uncorrelated risk buckets (`SPY`/`QQQ` in `BROAD_US_INDEX`, `NVDA`/`AVGO` in `SEMIS`, `AAPL`, `MSFT`, `AMZN`, `META`/`GOOGL`, `GLD`, `TLT`, plus `1x` inverse `SH`/`PSQ` strictly gated to confirmed bearish index regimes). Quotes combine Yahoo Finance v8 (`1m`/`5m`/`1d` OHLCV across `query1`/`query2` edges), CNBC batch SIP quotes (halt & ex-dividend guards), and Nasdaq live NBBO bid/ask spreads (`2`-of-`3` Byzantine feed tolerance).
2. **Session VWAP + `5m`/`15m` EMA Alignment + Kaufman Trend Efficiency (`src/signals.mjs`)**:
   Requires price above Session VWAP (`0.10 <= vwapZ <= 2.25`), aligned `5m` and `15m` intraday EMAs, **Kaufman Efficiency Ratio $\text{ER} \ge 0.28$**, and tight live NBBO spread (**$\le 6.0\text{ bps}$**), skipping the noisy opening 15 minutes (`09:30–09:45 America/New_York`).
3. **$\ge 75\%$ USD Cash Reserve, `-0.22%` Daily Split Stop & Early 4-Tier Profit-Lock Ratchet (`src/risk.mjs`)**:
   - **Capital Discipline**: Maintains **$\ge 75.0\%$ USD cash reserve** ($\le 25.0\% = \$25,000$ max total gross stock exposure), max **$7.5\%$ ($\$7,500$) per symbol**, and at most **$4$ concurrent uncorrelated buckets**.
   - **Daily Hard Stop**: **`-0.22%`** from `dayOpenEquity` flattens $100\%$ to cash for the remainder of the session.
   - **Early 4-Tier Profit-Lock Ratchet**: **`+0.12%` $\to$ lock `+0.05%`**, **`+0.25%` $\to$ lock `+0.15%`**, **`+0.48%` $\to$ lock `+0.33%`**, **`+0.85%` $\to$ lock `+0.62%`** (plus trailing lock above `+1.10%`), and mandatory $100\%$ flatten-to-cash at **`15:50 America/New_York`** (`0` overnight gap risk).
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
