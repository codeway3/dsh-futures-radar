# dsh-futures-radar · Futures Trend Radar

**English** | [中文](README.zh-CN.md)

A [DSH](https://github.com/deepseek-ai) plugin that monitors Chinese commodity futures with a daily
trend-breakout strategy computed on the **volume-weighted index**. After the close it builds the next
session's task list; while trading it watches live quotes and alerts on **trigger / close confirmation /
stop / take-profit**, journalling every alert for post-trade review.

> The early "30-second volume-spike" logic was removed: backtests showed it merely confirmed moves
> after the fact (negative expectancy for every holding window). The trend strategy remains, and
> 0.2.0 adds an independent options-anomaly MVP (off by default).

## Options-anomaly MVP (0.2.0)

- Covers 61 Sina commodity option products with a matching futures product and an active option market (selected-contract max open interest ≥ 500 lots; including nickel `ni` and tin `sn`), separate from the trend state machine and its journal. The options tab defaults to candidate products and adds exchange filters, search and collapsible product groups for scanning at scale.
- Alert noise controls: the first scan only establishes a price baseline without back-filling alerts; each product emits at most one alert per scan (the highest-scoring candidate). The **first alert of each trading day** (night session belongs to the next trading day) uses the original low thresholds 0.4% underlying move / 20% option move / 15% Gamma contribution for early attention; subsequent alerts that day use the tightened 0.8% / 30% / 20% thresholds. Near-expiry contracts (DTE ≤ 1) may alert once per trading session.
- Each product automatically uses its nearest expiry without a fixed 30-day filter and tracks only the two nearest strikes on the
  call side, the two nearest strikes on the put side, and the two largest remaining open-interest
  contracts: 6 contracts per product.
- Uses Sina's commodity option chain and scans every 5 seconds; the options tab shows the chain plus
  candidate/watch states.
- Detection uses underlying move, large option repricing, Gamma contribution, bid/ask/spread,
  open interest and top-of-book depth. Near expiry is no longer a trigger condition; expiry-week
  options are only colour-tagged.
- Sina does **not** provide option volume; buy/sell sizes are shown as book depth and are never
  treated as volume.
- Missing bid/ask, wide spreads or low open interest produce only a watch row, never a candidate
  alert.
- The options tab shows each contract's blocking conditions, the post-trigger text and recent
  triggers; the alert text includes the underlying's Chinese name, direction, selection source,
  specific trigger checks. A contract only alerts again after its option price rises at least another
  20% from the last alert; fixed elapsed time alone never repeats it, and no option alerts fire after close. Near-expiry contracts (DTE ≤ 1) are the exception: they can alert once per morning/afternoon/night session.
- Snapshot recorder: while options are enabled and the page is running, every 5 seconds during
  trading hours the selected contract quotes are appended to
  `~/.dsh/futures-radar/options/snapshots/YYYY-MM-DD.ndjson.gz` (one JSON tick per line) for later
  backtesting. It currently follows the client poll, so nothing is recorded while the page is closed.
- After the close the options endpoint reuses the last result and does not call Sina; upstream scan
  failures are appended to `options/errors.jsonl`.
- Off by default; enabling it adds the options poll but keeps the existing client-driven model.
- Discovery only: no auto-trading and no buy/sell advice. Black-76 is a scanning proxy for these
  American-exercise options.

## Strategy at a glance

- **Main strategy**: 55-day channel breakout (close beyond the prior 55-day high/low) + MA20 > MA60
  (reversed for shorts) + volume ratio ≥ 1.2 + TRIX(12) aligned with its signal line. Enter at the
  next session's open.
- **Exits**: **fixed 5% stop** (default) / close below MA20 (above for shorts) / TRIX cross-back /
  40-day time exit.
- **Auxiliary (long only)**: a 20-day drop of ≥ 15% within the last 10 sessions, then a close back
  above MA10 while still under MA60; 20-day hold.
- **Portfolio layer**: at most 8 concurrent positions, at most 2 per sector, ranked by volume ratio;
  reverse signals merge into a single position.

Signals are computed on EastMoney's **weighted index** (`159.<variety>fi`) to avoid roll gaps. The
index itself is not tradeable, so fills are modelled at the next open of the main continuous contract.

**Single-source mode:** only EastMoney weighted daily bars are used. On fetch failure the cache is kept
and shown as stale; Sina main-continuous bars are no longer appended to the weighted history.

Backtest conventions and known caveats: [docs/trend-strategy.md](docs/trend-strategy.md) (Chinese).
PA (Al Brooks) phase-2 evaluation: [docs/pa-strategy.md](docs/pa-strategy.md) (Chinese) — strong-bar,
range and failed-breakout filters did not survive out-of-sample testing, so they stay advisory only.
Cross-sectional momentum evaluation: [docs/xs-momentum.md](docs/xs-momentum.md) (Chinese) — 20/60/120/250-day
long-short variants were not profitable, and all were negative in 2017.
ATR mean-reversion evaluation: [docs/atr-reversion.md](docs/atr-reversion.md) (Chinese) — win rate reached
55%, but PF was only 0.46 and max drawdown −87% to −97%.
Pairs evaluation: [docs/pairs.md](docs/pairs.md) (Chinese) — only SF/SM was positive on main-continuous
data, and it turned negative on weighted indices.
The SAR stop variant was retracted after a look-ahead fix (PF 1.14 vs 1.39); the default is now the
C1 structural stop (struct_atr / 1% / 50%).

## Backtest (2015-01 → 2026-11)

All published numbers come from `scripts/backtest-profiles.mjs`; the old fixed-stop figures remain only as
historical context.

## Alerts

| Kind | Condition | Level |
|---|---|---|
| `trigger` | Price crosses the 55-day high/low intraday (warning only) | normal |
| `stop` | A position touches its stop price | strong |
| `gap` | The open has already gapped through the stop; filled at the open and logged | strong |
| `tp` | A position reaches 2R (**hint only**, not part of backtest exits) | major |
| `confirm` | After the close: close beyond the channel + volume ratio + TRIX all pass. The alert states the concrete entry window (tonight's 21:00 night session / next day 09:00 morning session); whether to open is decided by the next-session task list (accepted by the portfolio → strong, rejected → normal) | strong/normal |

Each variety + kind + trading day alerts at most once.

**Trigger ≠ entry.** A trigger only means the price crossed the channel intraday; the close may pull
back, or volume/TRIX may fail. `confirm` is a post-close re-check and does **not** create an order by
itself — the next-session task list does, under the same portfolio rules (8 concurrent, 2 per sector).
The Signals tab labels every confirmation with "passed portfolio constraints" or "no entry + reason",
and lists unconfirmed varieties with the reason (close back inside, volume too low, TRIX not aligned).

## Journal

All alerts are appended to `~/.dsh/futures-radar/alerts.jsonl`:

```json
{"at":1762...,"type":"trend","kind":"trigger","code":"RB0","name":"螺纹","dir":"up",
 "price":3135,"level":"normal","text":"触发：突破 55 日高点 3130.00","day":"2026-11-10"}
```

```sh
# last 30 alerts
jq -r 'select(.type=="trend") | [.day,.kind,.code,.name,.price,.text] | @tsv' \
  ~/.dsh/futures-radar/alerts.jsonl | tail -30

# all alerts for one variety
jq -r 'select(.code=="RB0") | [.day,.kind,.price,.text] | @tsv' \
  ~/.dsh/futures-radar/alerts.jsonl
```

### Options replay

Options data lives under `~/.dsh/futures-radar/options/`:

- `events.jsonl` — every option trigger (including repeats/re-arms) with its full text and price;
- `snapshots/YYYY-MM-DD.ndjson.gz` — one line per 5-second tick while the page is running, with the raw quotes
  for all 90 selected contracts; nothing is recorded while the page is closed, so gaps are expected;
- `current-view.json` — the last complete display state, used to restore the options page after a plugin reload
  or while the market is closed; if missing, the latest snapshot is used as a fallback;
- `state-<product>.json` — last trigger time/price, first-scan baseline flag, the trading day of the first trigger and the session of the last near-expiry push; not quote history.

Offline replay (no radar process or network needed):

```sh
# all option triggers for a trading day
node scripts/options-replay.mjs --date=2026-12-17

# 5-second snapshot path for one product's triggered contracts, sampled every 30 seconds
node scripts/options-replay.mjs --date=2026-12-17 --product=cu --from=09:30 --to=10:30 --step=30

# one contract: trigger timeline plus quote path
node scripts/options-replay.mjs --date=2026-12-17 --code=a2703C5400 --step=30
```

The output shows trigger time and text, bid/ask, last price, option move, IV, Gamma contribution and
candidate/watch state. For raw trigger events alone, filter `options/events.jsonl` with
`jq 'select(.type=="option")'` and a timestamp range.

### Same-signal sizing comparison (500k, with portfolio caps)

`npm run backtest` uses weighted-index bars 2015-01 → 2026-11, 0.1%/side cost, max 8 concurrent /
2 per sector, and compares only the sizing profile:

| Profile | Trades | Win rate | PF | Annualized | Max drawdown | Ending equity |
|---|---:|---:|---:|---:|---:|---:|
| C1 | 679 | 33.7% | 1.42 | +9.6% | −26.3% | 1.437M |
| C2 | 677 | 34.1% | 1.62 | +13.8% | −31.9% | 2.224M |
| **C3** | **555** | **33.3%** | **1.33** | **+12.1%** | **−41.7%** | **1.872M** |

C3 now uses 12 concurrent positions, 3 per sector, 250% portfolio notional and a 12% portfolio risk
cap. That lifts the trade count from 182 to 555 (~47/year) while keeping the 2.5% per-trade risk, so
500k still buys one lot of CU/SN/AG. The cost is a higher drawdown (41.7% vs 26.3%), and actual max
concurrency is still 4 — the 12 slots are a ceiling, not a target.

C2 is kept only in the historical backtest script and is no longer available at runtime.

**Drawdown caliber:** the equity curve is marked **daily** — every trading day in the window revalues
open positions at each variety's close (a missing day carries the previous close forward, capped at
10 trading days) instead of only updating equity on exit days.

**Rebound fix:** the old `backtest-profiles.mjs` passed a single bar to `reboundSignal`, so the
rebound channel always produced 0 trades. The C1/C2/C3 table above now includes both main and rebound;
it is not directly comparable with the main-only tables in `docs/pa-strategy.md` and
`docs/atr-reversion.md`.

### Reproducing the backtest data

The backtest datasets (weighted index / main-contract dailies) are large and come from an upstream
source, so they are **not committed**; what is committed is the **fetch command + fingerprint**
(`data/backtest-datasets.json`):

```sh
# 1) verify the local data still matches the recorded fingerprints (exit 1 if missing/drifted)
npm run backtest:data

# 2) rebuild the data with the recorded command (weighted-daily needs only the python3 stdlib)
python3 scripts/fetch-backtest-data.py --dataset weighted-daily
python3 scripts/fetch-backtest-data.py --dataset main-daily      # requires akshare

# 3) re-run the backtest
npm run backtest
```

- A fingerprint mismatch means the upstream data changed (or the local copy was edited): the numbers
  must then be re-evaluated instead of quoted from the table above.
- The weekly backup `tmp/cache-weekly-agg.json` is aggregated from the dailies and can be rebuilt
  byte-for-byte with `python3 scripts/aggregate-weekly.py`.
- A missing dataset now fails with the fetch command instead of a raw `ENOENT` stack.

## Sizing profiles (C1 default / C3 small account)

Open the left-sidebar **Trend Radar** entry → **Config**. Enter dynamic account equity; risk per trade
is fixed by the profile:

| Profile | Risk/trade | Portfolio notional | Portfolio margin | Portfolio risk | Notes |
|---|---|---|---|---|---|
| **C1 conservative (default)** | 1.0% | 150% | 30% | 5% | Structural stop + 0.3ATR; at 500k CU/SN/AG size to 0 |
| **C3 small account** | 2.5% | 250% | 40% | 12% | 12 positions / 3 per sector; at 500k, 1 lot of CU/SN/AG; 100% single-name notional cap |

```
stop distance = broken 55-day level + 0.3ATR (falls back to 1.5ATR when the level is on the wrong side, 1%–8%)
position size = min(risk/trade ÷ stop distance, notional cap; C1 50%, C3 100%)
lots          = min(notional budget ÷ contract, risk budget ÷ per-lot risk)   (rounded down)
```

### Signal sources (shared account)

This is not two accounts. Two entry rules run against one real-position set and one set of portfolio
limits:

- `breakout` — main strategy, uses the active C1/C3 sizing profile;
- `rebound` — right-side confirmation after a sharp drop, with its own signal/stop config but the
  same account sizing.

Toggle them in **Config → Signal sources**. At least one is required; enabling both is allowed:

- same code + same direction is merged into one task tagged `breakout + rebound`;
- opposite directions are a strategy conflict: no automatic entry, only a rejection record;
- one shared set of **manually confirmed real positions**, tasks, confirmations and skips;
- a code already held manually is never opened again;
- every task/confirmation carries a `strategy` tag.

Portfolio caps keep positions oldest-first and drop the **newest** position when notional, margin or
risk would exceed the cap; rejected entries are returned as `capRejected`.

Rejecting an open task removes it from the real-position and portfolio checks; the next rebuild is
free to evaluate the remaining contracts.

Contract multipliers live in `data/multipliers.json`; the `unverified` list (BZ/PL/AD) should be
checked against exchange notices.

When the computed lots are 0 the plugin raises a **0-lot signal** alert and does **not** enter a
position.

## CLI

```sh
npm run trend                                    # scan 61 varieties, print the next-session plan
node scripts/trend-scan.mjs --json               # machine-readable
node scripts/trend-scan.mjs --only=RB,M --date=2026-11-09
node scripts/trend-scan.mjs --profile=C3 --equity=500000 --strategies=breakout
```

Default output (monitoring scope only):

```
监控起点 2026-11-10：历史持仓 5 个不计入（--all 显示全部）
── 当前持仓（组合层约束后 0/8）──
  （空仓）
── 明日任务 ──
  （无）
```

`--all` also shows historical positions and their exits. (CLI output is currently in Chinese.)

## Self-checks

```sh
npm run check                     # syntax
npm run selftest                  # 30 strategy + 48 alert + 9 mark-to-market tests
npm run selftest:trend            # strategy logic
npm run selftest:trend:monitor    # alert logic (incl. runtime end-to-end)
npm run selftest:options          # chain parsing, Black-76/IV, near-expiry Gamma and liquidity gates
```

## Entry and config

The left-sidebar **Trend Radar** icon opens the main page with three tabs:

- **Signals**: status, positions (lots/actual risk/margin), 0-lot signals, next-day tasks, close confirmation, recent alerts;
- **Options**: 15-product nearest-expiry 6-contract scan, candidate/watch status, quote quality, IV/Gamma and Gamma contribution;
- **Config**: equity, sizing profile (C1/C3), signal sources, watch/exclude lists and the options-anomaly switch (off by default).
- **Config**: account equity, sizing profile (C1/C3), signal sources, included/excluded varieties.

There is no standalone settings page, enable switch or quiet hours any more; removing the plugin stops it.

## Data and limitations

- Sources: EastMoney weighted index (daily klines), Sina real-time snapshots.
- Daily cache: `~/.dsh/futures-radar/trend-daily.json`. Refreshes are incremental (only the last 30 days
  once history exists). Daily bars are only fetched while the target trading day is not settled: one
  attempt after 15:15, then 30m → 1h → 2h → 4h backoff (capped at 6h); stop as soon as the close is
  settled. There is no 2h/4h full-universe intraday sweep. Requests are spaced 1–2s apart; after 3
  consecutive failed refreshes the plugin trips a breaker (6h, then 12h, then 24h). The Signals tab
  shows the next daily refresh time (normally the next 15:15) and per-code failure reasons. When the
  EastMoney K-line endpoint is anti-bot blocked, the close path first uses the **futsseapi full-market
  contract snapshot** (five exchange requests) and computes the weighted bar by open interest; per-variety
  push2his calls are reserved for history gaps. A newly listed variety with no cached history is marked
  **pending history**, excluded from failure/breaker counts, and joins the strategy only after enough
  samples exist.
- Close task: after 15:15, confirmation completes only when the cache was refreshed after 15:10 and at
  least 90% of varieties with enough history contain the target day's bar. An in-progress bar for the
  current day no longer blocks confirmation of the previous trading day. The Signals tab shows whether
  today's close task is done, pending data, or before 15:15.
- The weighted index is not tradeable; stops are intraday-touch fills with gap opens honoured; limit-up
  / limit-down days are not special-cased; 2R is a hint, real exits use MA20 / TRIX / fixed stop / time.
- Price mapping: alert levels convert weighted-index levels to the main contract using
  `prev settlement / weighted prev close`, falling back to 1:1 when the ratio is outside 0.8–1.25.
  Historical positions use the current ratio (entry-day ratios are not stored).
- Trading-day attribution: the night session starting at 21:00 belongs to the **next** trading day
  (Friday night → next Monday); 00:00–02:30 still belongs to that day. Dedupe, confirmation and
  journal dates follow this rule. Exchange holidays are modelled for 2026–2027; outside that range
  the calendar falls back to weekends only and `op=health` reports `calendar.covered=false`.
- Monitoring scope: `~/.dsh/futures-radar/monitor-start.json`. Only entries after that date are
  monitored; historical positions do not raise stop/take-profit alerts (`--all` shows them).
- Deployment assumption: all time checks (15:10 / 15:15 / 21:00, trading-day attribution) assume the
  machine runs in **UTC+8**.

## Install

Requires Node.js 24.22.3+ / 26.13.1+ and **DSH `^0.3.0-rc.2 || ^0.4.0-rc.1`** (0.3.x / 0.4.x; a build that provides the `webServer` service). It also consumes the shared **`dsh-futures-data`** service via `inject: ['webServer', 'futuresData']` for snapshots, weighted daily bars, options and calendar data. `package.json` pins the published GitHub tag `codeway3/dsh-futures-data#v0.1.1`; standalone/published installs must install the base package as a resolvable dependency too.

1. Link or copy this package into the profile's `node_modules`:

   ```sh
   ln -s /path/to/dsh-futures-radar ~/.dsh/profiles/desktop/node_modules/dsh-futures-radar
   ```

2. Register the bundle in the profile's `cordis.patch.yml`:

   ```yaml
   - insert:
       - id: futures-radar
         name: 'dsh-futures-radar'
   ```

3. Restart DSH (or toggle the plugin) and open **Trend Radar** in the left sidebar.

## License

MIT — see [LICENSE](LICENSE).
