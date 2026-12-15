# Changelog

All notable changes to this project are documented here.

## Unreleased

### Added

- 2026–2027 交易日历；超出覆盖范围时 `calendar.covered=false` 并降级为只跳周末。
- 雷达 CI：语法检查、全部自测和渲染冒烟。
- P1 刷新异常测试与 calendar 覆盖测试。
- 回测数据集指纹清单 `data/backtest-datasets.json`（sha256 / 字节数 / 覆盖区间 / 取数命令），
  配套 `scripts/fetch-backtest-data.py`、`scripts/aggregate-weekly.py` 与校验工具
  `scripts/backtest-data.mjs`（`npm run backtest:data`）。
- 逐日盯市权益曲线自测（`scripts/selftest-equity-curve.mjs`），锁住持仓期浮亏必须计入最大回撤。

### Fixed

- 后台日线刷新 reject 不再静默吞掉：写入 `lastRefreshOk`、`lastError`，并正常累加失败次数/熔断。
- 同步刷新异常同样进入失败计数，不再绕过 `finishRefresh`。
- 中金所快照昨结算改用 `f14`，修正涨跌幅锚点。
- 手动真实仓的入场价/止损价不再重复乘主连比价，避免同仓止损位被二次缩放。
- 实盘开仓任务改用 `planVariety` 状态机，避免回测已持仓、实盘又按最新一根重复开仓。
- 快照替换同日末根前校验成交量和高低点，半截快照不再覆盖更完整的 bar。
- 刷新失败/成功时间、退避与熔断状态持久化，重启后继续遵守退避。
- 回测辅2通道修复：`backtest-profiles.mjs` 曾把单根 bar 传给 `reboundSignal`，辅2 恒为 0 笔。
  修正后 C1/C2/C3 均为主策略+辅2，交易数与绩效已重跑（C3 257→555 笔）。
- 回测最大回撤改为逐日盯市：旧口径每个品种只取进出场两个价格点，持仓期浮亏不进回撤，
  最大回撤被系统性低估。三份回测共用 `scripts/lib/equity-curve.mjs`，缺价沿用上限 10 个交易日。
- 实盘 `planVariety` 的 `fromDate` 之前信号现在仍消耗去重窗口，与 CLI/回测一致。
- 配对回测成本改为两腿合计 0.002（原 0.004 多算一倍），回撤改为逐日盯市。

### Changed

- 盘中已有监控位后的日线刷新改为后台执行，避免一次上游抓取阻塞行情/提醒请求。
- 兼容声明升级到 DSH `0.3.0-rc.2`（React 19 客户端运行时），版本 `0.1.4`。
- 雷达设计稿归档到本仓库 `docs/radar-design.md`。
- 回测年化分母收紧为成交交易的持有区间（C3 年化 +15.9%→+16.1%）；交易数、胜率、PF 不变。
- 回测脚本改从数据集清单取数：缺文件时报出取数命令，指纹漂移时告警
  （`RADAR_VERIFY_DATA=1` 时直接报错）。

## 0.1.3 — 2026-11-25

### Fixed

- Trend API health no longer reads the removed strategy-replay positions field.
- Manual real positions now get MA/TRIX/hold-expiry exit alerts after the close even when the quote
  feed is frozen; exits use the confirmed strategy's exit configuration.
- Exit alerts are persisted separately from the daily alert set so the 21:00 trading-day rollover
  does not send the same exit twice.
- Status reports stale data before the closed market, and `equity=0` is honored instead of keeping
  the previous account value.

### Changed

- Removed strategy-replay positions and their task/portfolio paths; only manually confirmed real
  positions can block entries or consume portfolio limits.
- Manual position confirmation re-checks notional, margin, risk, concurrency and sector limits using
  the entered price, stop and lots.

## 0.1.2 — 2026-11-23

### Added

- Parallel strategies (`breakout` / `rebound`) sharing one account, position set, task list and
  confirmation list; opposite signals on the same variety are reported as strategy conflicts.
- `admitExposure()` as one admission path for concurrency, sector, notional, margin and risk.
  Manual real positions now consume the same limits as strategy positions.
- `dataSource` / `dataStale` in the API and the status badges.
- `gap` journal entries when a stop is crossed at the open.
- Regression coverage for zero-lot restart dedupe and gap-stop replay.

### Changed

- CLI accepts `--profile`, `--equity` and `--strategies`; tomorrow's tasks are capital-checked.
- Data is single-source: when EastMoney fails, the cached weighted history is kept and marked stale;
  Sina main-continuous bars are no longer appended to the weighted series.
- README backtest numbers now come from `scripts/backtest-profiles.mjs`; the orphan C1 approximation
  table was removed.

### Fixed

- Skipped signals no longer produce confirm/trigger/zero-lot alerts, while close/stopped tasks remain
  visible.
- `zeroAlerted` is persisted and seeded so a rebuilt runtime does not re-send the same zero-lot signal.
- Duplicate entries in the recent-alert list were removed.
- Manual positions block same-variety strategy entries and are shown as the active exposure.
- `capRejected` keeps the concrete rejection reason in the panel.

### Tests

- 30 strategy tests and 38 alert/runtime tests.

## 0.1.1 — 2026-11-19

### Added

- Manual confirmation of real positions: enter actual fill price and lots before a signal enters
  the holdings area; record an exit price later for review.
- Action cards for tomorrow: direction, lots, entry, stop, 1R/2R targets, risk amount, volume ratio,
  sector and `#rank`, with separate 0-lot observations and required-equity hints.
- C1/C2 sizing profiles (structural stop + ATR buffer) and a draft/save config flow with an explicit
  save/discard bar.
- Replay reset from the monitor start date, so cleared historical positions no longer occupy
  portfolio slots.
- A sector backfill quality gate: the second slot in a sector requires volume ratio >= 1.3.
- CLI fallback to the local cache when the upstream refresh fails (`source=cache`).

### Changed

- Signals page restructured: content scrolls inside the panel, action/manual-confirm sections are
  shown first, and the layout uses a wider responsive grid.
- Tasks and confirmations are ranked by volume ratio; 0-lot signals remain visible as observations
  instead of disappearing or being counted as executable tasks.
- `trend-scan.mjs` defaults to C1 and reports cache-sourced output distinctly.

### Fixed

- The same close confirmation could be pushed twice and with contradictory acceptance when the
  night session crossed a trading day and equity/profile changed; a persistent `confirmSent` set now
  suppresses the duplicate.
- Confirmation reference prices drifted 2–4% after the night session because the main/weighted ratio
  was recomputed from the current tick. The ratio is now anchored per signal day, re-derived from the
  earliest confirmation log, and persisted.
- Real-time trigger and position levels now use a pre-night settled anchor during the night session;
  ratio jumps are journaled once per code/day.
- Reference prices are rounded to known tick sizes (AG/AU/CU/AL/ZN/SN) with a 2-decimal fallback.
- `seedSeen` could reference an undefined day; the confirm sent set and anchor cache are now seeded
  and persisted across restarts.
- Rejected/0-lot confirmations and tasks could disagree; sizing and portfolio decisions now share
  the same 0-lot and backfill rules.

### Tests

- 28 strategy tests and 32 alert/runtime tests, including the equity-change + cross-trading-day
  duplicate case, anchor stability, log-ratio precedence and legacy fallback.

## 0.1.0 — 2026-11-11

First versioned release (the repository had no prior commits).

### Added

- Close confirmation (`confirm`) with portfolio-acceptance marking, reference entry/stop/2R levels,
  estimated risk amount and lots.
- Concrete entry window in confirmations and the panel: tonight's 21:00 night session
  (where the product has one) or the next trading day's 09:00 morning session, including the
  cross-midnight night-session case.
- Trading-day attribution: the 21:00 night session belongs to the next trading day.
- Position sizing from account equity and risk per trade, with main-continuous price mapping.
- 2R take-profit hint (display only, not a backtest exit).
- Bilingual documentation: English `README.md` (default) and Chinese `README.zh-CN.md`.

### Changed

- Default stop is the fixed 5% stop; the SAR stop variant was retracted after a look-ahead fix.
- Trigger alerts are `normal` level; confirmations are `strong` when accepted, `normal` when rejected.
- Confirmations target the most recent closed trading day and back-fill when the app is opened
  after 21:00 or at the weekend; each trading day is confirmed once and restarts do not re-push.
- Host task list now shares the CLI plan (`buildPlan`) instead of using raw signals.
- The alert journal records `dataDate` and `dataAt` for traceability.

### Fixed

- Partial intraday bars could confirm a signal early (15:15 window + settled-data quorum).
- Panel confirmations, host tasks and the CLI plan could disagree on stale bars and rebound entries.
- A failed daily refresh caused a full 61-variety refetch on every tick.
- Sunday 01:00 was attributed to the wrong trading day.
- Rejected confirmations were journalled as `strong`.
- Rejected confirmations no longer display executable prices in the panel.

### Tests

- 28 strategy tests and 21 alert tests, including runtime end-to-end cases for stale bars,
  rebound confirmations, refresh throttling and the 21:00 back-fill.
