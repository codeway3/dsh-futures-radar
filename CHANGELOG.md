# Changelog

All notable changes to this project are documented here.

## Unreleased

### Fixed

- 收盘确认改用与明日任务同源的策略状态机判定，只把真正的新开仓信号列为确认；已有前序信号/持仓、20 日去重窗口内再次突破、规则未通过分别展示具体原因（含上次信号日期、距今交易日与剩余窗口），不再使用模糊的“去重/组合层”兜底文案。
- 收盘确认的“当天触发过”集合改为按交易日单独持久化（`triggeredByDay`），不再依赖只保留 50 条的 `recent`，避免触发记录被后续提醒挤掉。
- 确认卡片展示全部未确认品种（移除仅显示前 8 条的截断），并单列当日已选择“不买入”的品种；确认日志补充通道、策略、接受状态与拒绝原因字段。

### Changed

- 放宽 `engines.dsh`、宿主 peer 依赖范围到 `^0.3.0-rc.2 || ^0.4.0-rc.1`，兼容 DSH 0.3.x 与 0.4.x；补充 `0.4.0-rc.1` 兼容标记。

## 0.2.4 — 2026-12-25

### Changed

- 快照、加权日线、期权元数据/期权链与交易日历迁移到共享底座 `dsh-futures-data`（Host 注入 `futuresData`）；日线脚本使用底座 `standalone` 客户端。
- 旧快照/Eastmoney/期权/日历实现改为兼容导出，运行时主路径不再直接请求上游；依赖改为固定 GitHub 标签 `dsh-futures-data#v0.1.1`。
- 期权监控覆盖先扩展到 70 个，再按所选合约最大持仓量 ≥500 手收敛到 61 个品种（剔除丙烯、瓶片、纯苯、焦炭、氢氧化锂、国际铜、铸造铝合金、瓦楞原纸、胶版印刷纸）；期权页默认候选视图，增加交易所筛选、搜索、按品种折叠展开。
- 期权降噪：阈值收紧至标的 0.8% / 期权 30% / Gamma 20%；每个交易日首次触发仍用原始低阈值（0.4% / 20% / 15%），首次触发后当日才切换为紧阈值；每品种每次扫描最多推送最高分的一个合约；首次扫描只建基线不补发；DTE≤1 临期合约每个开盘时段最多推送一次。
- 修复日线刷新传入 `yyyymmdd` 导致底座日期过滤为空、趋势缓存长期停留在 12-18 的问题。

## 0.2.3 — 2026-12-18

### Added

- 收录上期所新品种**瓦楞原纸**（代码 `CM`，2026-12-18 上市，60 吨/手，最小变动价位 1 元/吨，
  夜盘 21:00–23:00），纳入能化板块与默认跟踪列表；支持按俗称「瓦楞纸」搜索；首批合约为 CM2705–CM2712。
- 增加东财代码冲突保护：`159.cmfi` 实际是「化工板块」而非瓦楞原纸加权指数，CM 暂不进入
  趋势计算，等待真实加权历史，避免把化工板块价格误当 CM 行情。

## 0.2.2 — 2026-12-17

### Added

- 期权监控页增加恢复快照持久化：交易时段将最近一次完整展示状态写入
  `options/current-view.json`，插件重载或休市后自动恢复；若该文件尚未生成，则从最新的
  5 秒快照恢复最后盘面，开盘后照常刷新。
- 新增 `scripts/options-replay.mjs`：直接从 `options/events.jsonl` 与
  `options/snapshots/YYYY-MM-DD.ndjson.gz` 复盘触发时间轴和 5 秒盘口路径，不需要启动雷达。

## 0.2.1 — 2026-12-17

### Fixed

- DSH 兼容声明由精确的 `0.3.0-rc.2` 改为 `^0.3.0-rc.2`，兼容 DSH 0.3.x（含 0.3.0-rc.3），
  不再因宿主补丁升级被整体禁用；当前宿主为 0.3.0-rc.3。

## 0.2.0 — 2026-12-15

### Added

- 期权异动 MVP：按持仓量优先覆盖 15 个活跃商品期权品种；每品种自动取最近到期期权，不做固定 30 天过滤，
  只追踪看涨/看跌各最近 2 个行权价 + 剩余持仓量最大 2 个，共 6 个合约。
  5 秒级扫描 Gamma 重定价，区分“候选 / 观察 / 报价缺失”，不把买量当成交量。
  不再将“临近到期”作为触发条件；末日期权仅用颜色标签标注；
  同一合约只有在价格较上次触发进一步上涨 ≥20% 时才再次通知，收盘后不提示、固定时间到期不重复。
- 期权页签、可选开关（默认关闭）、`op=options` 路由、`options/events.jsonl` 事件日志。
- 5 秒期权快照记录器：交易时段把每轮选中合约的原始报价追加到按日 gzip NDJSON，供后续回测使用；
  当前依赖客户端轮询，页面关闭期间不记录。
- 修复休市轮询仍请求新浪导致的 timeout 提示：休市直接复用上一轮结果，不请求页面发现/期权链，
  也不弹期权错误；上游错误改写入 `options/errors.jsonl` 便于后续排查。
- Black-76 价格、IV、Delta/Gamma/Vega 与价格归因；明确标注为美式期权的扫描代理。
- `scripts/selftest-options.mjs` 与新浪 8 列 down 行解析回归。
- 修复期权页「最近触发」数量显示为最近 20 条、列表却只渲染最近 10 条的不一致。
- 期权页版面优化：期权链按品种分组为卡片，支持「全部/候选/观察」筛选，指标改为紧凑网格；
  「最近触发」改为两列展示全部记录。

## 0.1.4 — 2026-12-15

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
