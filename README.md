# Meridian Equity Alpha (`predicted-stocks-week-01`)

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Past-Tang/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Autonomous low-volatility multi-factor US equities trading engine built for [make.fun — Race a live US equities bot on predicted.gg for a week (`predicted-stocks-week-01`)](https://make.fun/bounty/predicted-stocks-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) across five regular NYSE trading sessions on **predicted.gg**, ranked by annualized Manipulation-Proof Performance Measure $\text{MPPM}(\gamma = 10)$ with exact ties broken by lower `max_drawdown`.

## Quantitative Design for $\text{MPPM}(\gamma = 10)$

The sealed competition scorer ranks entries over the five NYSE trading-day splits ($T = 5$, $252$ trading days/year) via Goetzmann, Ingersoll, Spiegel, and Welch (2007):

$$\text{MPPM}(\gamma = 10) = -\frac{252}{9} \ln \left( \frac{1}{T} \sum_{t=1}^{T} \left( \frac{1 + r_t}{1 + rf_t} \right)^{-9} \right) \approx 252 \left[ \bar{x} - 5 s_x^2 + \frac{55}{3} m_{3,x} - \frac{165}{2} m_{4,x} \right]$$

where $1 + x_t = (1 + r_t)/(1 + rf_t)$ denotes the daily gross excess return over the risk-free split benchmark $rf_t$. At relative risk aversion $\gamma = 10$, optimal Merton-Kelly portfolio volatility for an annualized Information Ratio $\text{IR}$ is $\sigma_{\text{ann}}^* = \text{IR} / 10 \approx 6.5\%\text{--}7.5\%$ ($\sigma_d^* \approx 40\text{--}47\text{ bps/day}$), whereas high-beta or concentrated single-stock bets suffer a quadratic $5\sigma^2$ variance penalty and severe $-9$ power-mean left-tail convexity.

**Meridian Equity Alpha** is engineered directly around the $\text{MPPM}(\gamma = 10)$ objective:

1. **Eliminating Uninvested Cash Drag via Zero-Variance T-Bill Carry (`SGOV` + `BIL` + `BOXX`)**:
   Uninvested USD cash on `predicted.gg` accrues $0\%$ interest while the window benchmark deducts daily risk-free return $rf_t > 0$ ($\approx -4.28\%$ annualized `MPPM` drag on flat cash). Idle non-active equity capital (up to $68\%$ gross reserve, keeping a $5\%$ cash settlement buffer) is allocated across three ultra-liquid US Treasury / Box-spread ETFs (`SGOV`, `BIL`, and `BOXX` — all `asset_class: "stock"` and past their December ex-dividend dates) with an $8\%$ no-churn deadband so reserve capital harvests 7 calendar days of risk-free carry across the holiday window for ~1 bp one-time entry cost.
2. **Multi-Source Consensus US Equity Feed (`src/feeds.mjs`)**:
   Aggregates Yahoo Finance v8 historical (`1d`) and intraday (`5m`) OHLCV (`query1` + `query2` automatic edge failover with retry backoff), CNBC Real-Time Batch SIP quotes (including trading halt and ex-dividend day guards), and Nasdaq official real-time quote fallback into median consensus prices across a 17-instrument universe.
3. **Yang-Zhang Volatility + Multi-Horizon Momentum + Intraday VWAP / Wilder RSI-14 Timing (`src/signals.mjs`)**:
   Estimates drift-independent Yang-Zhang (2000) OHLC + 5-minute realized intraday volatility, and blends 5d/10d/20d/EMA-crossover trend, cross-sectional relative strength, and intraday session VWAP pullback + Wilder RSI-14 mean-reversion across 14 active instruments (`USMV`, `SPLV`, `QUAL`, `SPY`, `QQQ`, `GLD`, `IEF`, `XLK`, `XLF`, `XLV`, `XLP`, `AAPL`, `MSFT`, `NVDA`), gated by an EMA-10/EMA-20 market breadth & volatility-stress regime detector.
4. **Shrunk Covariance Volatility Targeting, Diversification Bonus & 3-Tier Drawdown Brake (`src/risk.mjs`)**:
   Sizes active positions via fractional-Kelly $\gamma = 10$ weights boosted by low/negative SPY correlation (`GLD`, `IEF`, `USMV`), scales the active book using a shrunk empirical correlation matrix to target `6.8%` annualized volatility (`~0.43%` daily portfolio std dev), and enforces a 3-tier intraday / peak-to-trough drawdown brake to protect both $\text{MPPM}(\gamma = 10)$ and `max_drawdown`.
5. **Live Window Telemetry, TWAP Child-Slicing & Idempotent Execution (`src/bot.mjs`)**:
   Reads live `rf` and hard-gate counters (`window_fills`, `tagged_orders / orders_accepted`) from `/v1/agents/{handle}/window`, slices large allocations (`> $14,000`) into TWAP collared-limit child orders to stay below venue `volume_cap` and clear `window_fills >= 10` immediately on Day 1, retries idempotently on `503 signing_unavailable` key rotations, and persists sequence state outside the repository.

## Repository Layout

- `main.ts` — Offline Node 22 sandbox entrypoint (`program/v1`, `env_secrets: false`, zero network); copies root `PREDICTED.json` byte-identically to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt file linking `@meridian-equity-alpha` via a 24/7 far-below-touch resting `BTC-USD` `$1.00` GTC limit order (`out_of_class_fills == 0`).
- `src/bind.mjs` — Deterministic `mf1:<40-char base32>` bind nonce & order helper.
- `src/feeds.mjs` — Multi-source live US equity & ETF quote/OHLCV ingestion with cross-source outlier filtering.
- `src/signals.mjs` — Yang-Zhang OHLC + 5-minute realized intraday volatility, Wilder RSI-14, session VWAP, and EMA-breadth regime-aware alpha signals.
- `src/risk.mjs` — $\gamma = 10$ fractional-Kelly sizing, shrunk covariance volatility targeting, and 3-tier drawdown brake.
- `src/bot.mjs` — Live NYSE trading daemon with `/v1/clock` session gating, venue order sequence reconciliation, collared limit execution, and persistent state outside the repository.

## Running Live & Dry-Run

```bash
# Live dry-run against real-time NYSE market feeds (no orders sent):
DRY_RUN=1 ONCE=1 node src/bot.mjs

# Production live daemon after submission (using submitted 8-char commit prefix):
CT_API_KEY=... RACE_COMMIT8=<commit8> POLL_INTERVAL_SEC=240 node src/bot.mjs
```

## License

MIT (`LICENSE`).
