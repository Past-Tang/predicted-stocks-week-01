# Northbridge Equity Desk (`predicted-stocks-week-01`)

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Autonomous bidirectional (`Bull + Bear`) low-variance `1x` US mega-cap & index intraday trading engine built for [make.fun — Race a live US equities bot on predicted.gg for a week (`predicted-stocks-week-01`)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) across regular NYSE trading sessions on **predicted.gg**, ranked by annualized Manipulation-Proof Performance Measure $\text{MPPM}(\gamma = 10)$ with exact ties broken by lower `max_drawdown`.

## Quantitative Architecture (`v4.0` — Bidirectional `1x` VWAP / Kaufman-ER & 5-Split `rf`-Exact Ratchet)

The sealed competition scorer evaluates entries over the five NYSE **daily close-to-close splits** ($T = 5$, $252$ trading days/year) via Goetzmann, Ingersoll, Spiegel, and Welch (2007):

$$\text{MPPM}(\gamma = 10) = -\frac{252}{9} \ln \left( \frac{1}{T} \sum_{t=1}^{T} \left( \frac{1 + r_t}{1 + rf_t} \right)^{-9} \right) \approx 252 \left[ \bar{x} - 5 s_x^2 + \frac{55}{3} m_{3,x} - \frac{165}{2} m_{4,x} \right]$$

Because $\gamma = 10$ imposes a steep $-5\sigma_{\text{ann}}^2$ variance drag and disqualifies entries at or below the 5-split `rf`-adjusted $\text{MPPM}(\gamma = 10) > 0$ hurdle from paid places, **Northbridge Equity Desk v4.0** combines clean `1x` bidirectional trend capture with strict capital and profit-ratchet discipline:

1. **Bidirectional `1x` Mega-Cap & Index Universe (`src/feeds.mjs`)**:
   Trades 8 verified shortable, easy-to-borrow `ALPACA_SIP` `1x` US leaders (`SPY`, `QQQ`, `NVDA`, `AAPL`, `MSFT`, `AMZN`, `META`, `GOOGL`) alongside `SH` and `PSQ` (`1x` inverse index ETFs) grouped into uncorrelated risk buckets (`BROAD_US_INDEX`, `SEMIS`, `CONSUMER_TECH`, `ENTERPRISE_CLOUD`, `ECOMMERCE_CLOUD`, `COMM_PLATFORMS`). Quotes fuse Yahoo Finance v8 (`1m`/`5m`/`1d` OHLCV across `query1`/`query2` edges), CNBC batch SIP quotes (halt & ex-dividend guards), and Nasdaq live NBBO bid/ask spreads.
2. **Bidirectional Session VWAP + `5m`/`15m` EMA + Kaufman Efficiency Signals (`src/signals.mjs`)**:
   - **Bullish `1x` Longs**: Price decisively above Session VWAP (`0.14 <= vwapZ <= 2.55`), `5m`/`15m` EMA bull alignment, positive 15-minute drift, **Kaufman $\text{ER} \ge 0.30$** (`0.42` required for counter-trend relative-strength longs in a bearish index tape), and NBBO spread $\le 3.5\text{ bps}$.
   - **Bearish `1x` Direct Shorts & `SH`/`PSQ`**: Captures clean intraday selloffs via direct `1x` shorting on breakdown leaders below Session VWAP (`-2.75 <= vwapZ <= -0.18`, `5m`/`15m` EMA bear alignment, negative 15-minute drift, **Kaufman $\text{ER} \ge 0.36$**, spread $\le 3.5\text{ bps}$) or `SH`/`PSQ` index expression, with zero-crossing protection and a **45-minute cooldown** after any exit.
3. **$\ge 75\%$ Cash/Collateral Reserve, `-0.20%` Hard Stop & 5-Split `rf`-Exact Profit-Lock Ratchet (`src/risk.mjs`)**:
   - **Capital & Anti-Churn Discipline**: Maintains **$\ge 75.0\%$ USD cash/collateral reserve** ($\le 25.0\% = \$25,000$ max total gross long+short stock exposure), max **$7.5\%$ ($\$7,500$) per symbol**, max $4$ distinct buckets, $\ge 15\text{m}$ minimum soft hold, and symmetric `-0.65%` signed per-position stops.
   - **5-Split `rf`-Exact Profit-Lock Ratchet**: Never profit-halts below `$100,105.00`; once `racePeakEquity >= $100,115.00` (where 5-split $\text{MPPM}(\gamma=10) \ge +0.015 > 0$ net of all 5 days of `rf`), arms a par-protecting trailing floor at `Math.max(100096, racePeakEquity - 32)` so strong trends run uncapped while pullbacks lock green above the 5-split `rf` par hurdle (`~$100,085.26`).
   - **Daily Hard Stop & Mandatory EOD Flatten**: **`-0.20%` (`-$200`)** from `dayOpenEquity` flattens $100\%$ to cash for the session, and mandatory **`15:50 America/New_York` (`20:50Z`)** EOD flatten exits all long and short positions $100\%$ to USD cash ahead of settlement.
4. **Calibrated Fill Pacing & Triple-Locked Bind Safety (`src/bot.mjs`)**:
   - Polls every `20s` during active NYSE hours (`240s` off-hours), paces `$1,850` collared-limit slices while `window_fills < 14` to clear `window_fills >= 12` cleanly with `100%` `mf1.<commit8>.<n>` tags, and triple-locks the resting `mf1:` `BTC-USD` `$1` GTC bind order (`ord_n6nthhqvk7czlmzslfsk4mxtye`).

## Repository Layout

- `main.ts` — Offline Node 22 sandbox entrypoint (`program/v1`, `env_secrets: false`, zero network); validates handle, `mf1:` bind nonce, `agent_id`, `order_id`, and Ed25519 signature before copying `PREDICTED.json` byte-identically to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt file linking `@northbridge-equity-desk` (`agt_t6lz5zifw4sj6enwqexn3f52mu`, order `ord_n6nthhqvk7czlmzslfsk4mxtye`).
- `src/bind.mjs` — Deterministic `mf1:<40-char base32>` bind nonce & resting `BTC-USD` order helper.
- `src/feeds.mjs` — Multi-source `1x` US equity/ETF `1m`/`5m`/`1d` OHLCV & live NBBO spread ingestion.
- `src/signals.mjs` — Bidirectional Session VWAP, `5m`/`15m` EMA alignment, Kaufman Efficiency Ratio (`ER >= 0.30` bull / `ER >= 0.36` bear), and regime detector.
- `src/risk.mjs` — Signed `>= 75%` cash reserve sizer, `-0.20%` daily stop, 5-split `rf`-exact profit-lock ratchet, and `15:50 ET` EOD flatten.
- `src/bot.mjs` — Dual-cadence (`20s`/`240s`) NYSE daemon, `--dry-run` mode, signed long/short fill-pacing slicer, and atomic state persistence.
- `test/v2-engine.test.mjs` — Offline unit test suite covering bidirectional sizing, signed short stops & EOD covering, 5-split `rf` ratchet, and bind guards.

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
