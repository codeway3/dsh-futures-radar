/**
 * 趋势策略 · 宿主运行时
 *
 * 负责：
 *   1. 维护加权日线缓存（磁盘 + 内存），按需刷新
 *   2. 用 trend.js 回放历史，得到「组合层接受后」的持仓与明日任务
 *   3. 每次轮询用实时快照评估 trigger / stop / tp 提醒，收盘后做 confirm 复核
 *   4. 所有提醒写入 journal（JSONL），供复盘
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TREND_DEFAULTS, REBOUND_CONFIG, SIZING_PROFILES, RUNTIME_PROFILE_KEYS, STRATEGIES, DEFAULT_STRATEGY_KEYS, computeSeries, buildPlan,
  stopLevel, liquidityOk, positionLots, admitExposure, closeExit, planVariety, diagnoseVariety,
} from './trend.js'
import { buildMonitorLevels, evaluateOne, MONITOR_DEFAULTS } from './trend-monitor.js'
import { fetchEastmoneyKline, fetchEastmoneyQuoteBar, fetchEastmoneyMarketDaily } from './eastmoney.js'

// 已核对的最小变动价位；未收录品种先按 0.01 兜底，避免输出 12 位小数
const PRICE_TICKS = { AG: 1, AU: 0.02, CU: 5, AL: 5, ZN: 5, SN: 10, LI: 20 }
// 东财加权日线个别新品的价格单位不同：LI 返回 68.44，实际为 68,440 元/吨。
// 只对已核对过的品种做定点缩放，避免误伤其他品种。
const BAR_SCALE = { LI: 1000 }
// 锚点结构变更时递增；旧版本的 ratioAnchor 不再直接信任，由日志重建
const RATIO_ANCHOR_VERSION = 2
const REFRESH_MS = 30 * 60 * 1000 // 收盘定稿/确认挂起时的刷新间隔
const SESSION_REFRESH_MS = 2 * 60 * 60 * 1000 // 盘中（含夜盘）2 小时刷一次
const BREAKER_AFTER = 3 // 连续失败几次后熔断
// 熔断时长：3 次 6 小时，4 次 12 小时，5 次及以上 24 小时
const breakerMs = (n) => (n >= 5 ? 24 * 60 * 60 * 1000 : n === 4 ? 12 * 60 * 60 * 1000 : 6 * 60 * 60 * 1000)
const HERE = path.dirname(fileURLToPath(import.meta.url))
// 东财 K 线接口被连续拒绝时，先冷却 30 分钟，期间保持缓存，不自动切源
let eastmoneyFailures = 0
let eastmoneyCooldownUntil = 0
const EASTMONEY_COOLDOWN_MS = 30 * 60 * 1000

/** 合约乘数表（手数计算用）：不可读时返回空表，手数显示为 — */
function loadMultipliers() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(HERE, 'data', 'multipliers.json'), 'utf8'))
    return { contracts: raw.contracts || {}, unverified: new Set(raw.unverified || []) }
  } catch {
    return { contracts: {}, unverified: new Set() }
  }
}

export function defaultTrendCachePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'futures-radar', 'trend-daily.json')
}

export function defaultSuppressPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'futures-radar', 'suppress.json')
}

export function defaultStartPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'futures-radar', 'monitor-start.json')
}

const ymd = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
// 必须用本地日期：toISOString 是 UTC，东八区 0–8 点会算成昨天
const pad2 = (n) => String(n).padStart(2, '0')
const ymdOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

/** 合并日线：新数据覆盖同日旧数据，按日期升序。用于增量刷新。 */
export function mergeBars(prev, next) {
  const map = new Map()
  for (const b of prev || []) if (b && b.date) map.set(b.date, b)
  for (const b of next || []) if (b && b.date) map.set(b.date, b)
  return Array.from(map.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}
/** 法定节假日（2026–2027；周末由 isTradingDay 另行排除）。 */
const CN_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23',
  '2026-04-06', '2026-05-01', '2026-05-04', '2026-05-05', '2026-06-19', '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
  '2027-01-01', '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12',
  '2027-04-05', '2027-05-03', '2027-05-04', '2027-05-05', '2027-06-09', '2027-09-15',
  '2027-10-01', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
])
export const isTradingDay = (d) => d.getDay() !== 0 && d.getDay() !== 6 && !CN_HOLIDAYS.has(ymdOf(d))

/** 节假日表覆盖范围；超出后只按周末降级，并由 calendarStatus 明确告警。 */
export const CALENDAR_COVERAGE = Object.freeze({ from: '2026-01-01', to: '2027-12-31' })

export function calendarStatus(d = new Date()) {
  const date = ymdOf(d)
  const covered = date >= CALENDAR_COVERAGE.from && date <= CALENDAR_COVERAGE.to
  return {
    date,
    covered,
    trading: isTradingDay(d),
    holiday: CN_HOLIDAYS.has(date) ? '法定节假日' : null,
    from: CALENDAR_COVERAGE.from,
    to: CALENDAR_COVERAGE.to,
  }
}

const nextWeekday = (d) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  do {
    x.setDate(x.getDate() + 1)
  } while (!isTradingDay(x))
  return x
}

/**
 * 期货交易日（2026–2027 按法定节假日表；超出范围只跳周末）：
 * - 21:00 起的夜盘属于下一个交易日（周五夜盘 → 下周一）
 * - 00:00–02:30 是前一晚夜盘的延续，仍属当天；周六凌晨属周五夜盘 → 下周一
 * - 周末白天归到下一个交易日
 */
const prevWeekday = (d) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  do {
    x.setDate(x.getDate() - 1)
  } while (!isTradingDay(x))
  return x
}

/**
 * 最近一个「已收盘」的交易日（收盘确认的目标日）：
 * - 15:15 之前 → 上一个工作日（当天还没收盘）
 * - 15:15 之后（含夜盘、周末）→ 当天/最近工作日，收盘价已定稿
 * 这样 21:00 之后打开插件，仍然能补做当天收盘确认。
 */
export function closedTradingDay(d = new Date()) {
  const m = d.getHours() * 60 + d.getMinutes()
  let base = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  if (m < 15 * 60 + 15) base = prevWeekday(base)
  while (!isTradingDay(base)) base = prevWeekday(base)
  return ymdOf(base)
}

const parseYmd = (s) => {
  const [y, m, d] = String(s).split('-').map(Number)
  return new Date(y, m - 1, d)
}

/**
 * 把「明日开盘」翻译成具体入场窗口：
 * 收盘确认后，下一交易日 N 的夜盘从收盘日 D 的 21:00 开始，早盘 N 日 09:00。
 */
export function entryWindowText(target, d = new Date()) {
  const D = parseYmd(target)
  const N = nextWeekday(D)
  const nextStr = ymdOf(N)
  const nightStart = new Date(D.getFullYear(), D.getMonth(), D.getDate(), 21, 0)
  // 夜盘跨零点，最晚到次日 02:30（不同品种 23:00 / 01:00 / 02:30）
  const nightEnd = new Date(D.getFullYear(), D.getMonth(), D.getDate() + 1, 2, 30)
  const nextOpen = new Date(N.getFullYear(), N.getMonth(), N.getDate(), 9, 0)
  const nextClose = new Date(N.getFullYear(), N.getMonth(), N.getDate(), 15, 0)
  if (d < nightStart) return `今晚 21:00 夜盘（若该品种有夜盘）或 ${nextStr} 09:00 早盘`
  if (d < nightEnd) {
    return ymdOf(d) === target
      ? `夜盘已开始（视品种至 23:00/01:00/02:30），或 ${nextStr} 09:00 早盘`
      : `夜盘时段（视品种至 01:00/02:30，部分已收），或 ${nextStr} 09:00 早盘`
  }
  if (d < nextOpen) return `${nextStr} 09:00 早盘`
  if (d < nextClose) return `已开盘，按现价执行（参考价为收盘价）`
  return `已错过计划窗口，按现价执行`
}

export function tradingDayOf(d = new Date()) {
  const wd = d.getDay() // 0=周日 … 6=周六
  const m = d.getHours() * 60 + d.getMinutes()
  if (m >= 21 * 60) return ymdOf(nextWeekday(d))
  if (m < 2 * 60 + 30) return wd === 6 || wd === 0 ? ymdOf(nextWeekday(d)) : ymdOf(d)
  if (wd === 0 || wd === 6) return ymdOf(nextWeekday(d))
  return ymdOf(d)
}

function varietyOf(code) {
  return String(code).replace(/\d+$/, '')
}

async function fetchWeighted(varLower, { begin, end } = {}) {
  // 东财的 159.cmfi 是「化工板块」指数，不是瓦楞原纸加权指数；新品种暂无可用加权日线，
  // 必须等待专门数据源，绝不能把化工板块价格当成 CM 的历史做趋势回放。
  if (String(varLower).toLowerCase() === 'cm') {
    throw new Error('东财暂无瓦楞原纸加权指数（159.cmfi 实为化工板块），等待加权历史')
  }
  // 单源模式：东财加权失败时只保留缓存，不再把新浪主连追加到加权历史。
  if (Date.now() < eastmoneyCooldownUntil) throw new Error('东财日线冷却中，保持缓存')
  let upstreamError = null
  try {
    const data = await fetchEastmoneyKline(varLower, { begin, end })
    if (data?.bars?.length) {
      eastmoneyFailures = 0
      eastmoneyCooldownUntil = 0
      return data.bars
    }
  } catch (err) {
    upstreamError = err
  }
  eastmoneyFailures += 1
  if (eastmoneyFailures >= 3) eastmoneyCooldownUntil = Date.now() + EASTMONEY_COOLDOWN_MS
  const detail = upstreamError ? `：${String(upstreamError?.message || upstreamError)}` : ''
  throw new Error(`东财日线获取失败${detail}，保持缓存`)
}

export function createTrendRuntime({ codes, catalogByCode, sectorOf, fetchSnapshots, fetchBars: fetchBarsOpt, fetchQuoteBar: fetchQuoteBarOpt, fetchMarketDaily: fetchMarketDailyOpt, now: nowOpt, journal, logger, cacheFile, suppressFile, startFile, manualFile } = {}) {
  const file = cacheFile || defaultTrendCachePath()
  const suppressPath = suppressFile || defaultSuppressPath()
  const startPath = startFile || defaultStartPath()
  const manualPath = manualFile || path.join(path.dirname(file), 'manual-positions.json')
  // 运行态（只放 lastTickAt，避免为它重写 2.5MB 的日线缓存）
  const stateFile = path.join(path.dirname(file), 'runtime-state.json')
  let bootAt = 0
  const fetchBars = fetchBarsOpt || fetchWeighted
  const fetchQuoteBar = fetchQuoteBarOpt || fetchEastmoneyQuoteBar
  const fetchMarketDaily = fetchMarketDailyOpt || fetchEastmoneyMarketDaily
  // 自测/回放会注入 fetchBars 来模拟失败，此时不要走真实网络的报价兜底，否则会掩盖测试注入的错误。
  // 若测试显式注入 fetchQuoteBar，则允许走报价兜底，专门覆盖 reject 分支。
  const allowQuoteFallback = !fetchBarsOpt || !!fetchQuoteBarOpt
  // 可注入时钟：自测固定到 15:20，避免依赖真实时段
  const now = typeof nowOpt === 'function' ? nowOpt : () => new Date()
  const today = () => tradingDayOf(now())
  // 参考价至少保留 2 位，避免日志/面板出现 12 位小数；完整 tick 表后续接入
  const roundPrice = (v, code) => {
    if (!Number.isFinite(v)) return v
    const step = PRICE_TICKS[varietyOf(code)] || 0.01
    return Number((Math.round(v / step) * step).toFixed(4))
  }
  const multipliers = loadMultipliers()
  let equity = 0
  let riskPct = 0.6
  let activeCfg = { ...TREND_DEFAULTS, ...SIZING_PROFILES.C1 }
  const state = {
    loadedAt: 0,
    refreshing: null,
    bars: {},          // var → bars
    replacedBars: [],  // 被新来源覆盖的原 bar（保留 OHLC + 来源，便于事后对账）
    updatedAt: 0,
    lastDate: null,
    dataSource: 'weighted', // 当前只使用东财加权指数，禁止与主连混写
    strategies: DEFAULT_STRATEGY_KEYS.slice(), // 启用的策略源（共享同一账户/持仓）
    levels: new Map(), // code → monitor levels
    prevClose: new Map(), // code → 加权前收盘（主连/加权比价锚点）
    refreshTriedAt: 0,    // 上次尝试刷新日线的时间（避免每 tick 全量重拉）
    refreshFailures: 0,   // 连续刷新失败次数（指数退避用）
    refreshErrors: [],    // 最近一轮逐品种刷新硬失败：[{code, at, reason}]
    pendingHistory: [],   // 无历史且日线源不可用的品种（等待历史，不计失败）
    lastRefreshAttemptAt: 0,
    lastRefreshSuccessAt: 0,
    pausedUntil: 0,       // 熔断截止时间（连续失败后暂停刷新）
    confirmPending: false, // 已收盘但日线未更新，确认扫描挂起
    confirmPendingDay: null, // 待定所属交易日
    closeRefreshAt: 0, // 收盘确认窗口上次强制补刷新的时间
    confirmWindow: null, // 最近一次确认对应的入场窗口文案
    rejectedTasks: [], // 被组合层拒绝的开仓（给确认卡片标注）
    seen: new Set(),
    seenDay: today(),
    triggeredByDay: new Map(), // day → Set(code)，当天触发过的完整集合（不随 recent 50 条截断）
    confirmSent: new Set(), // 已推送过的收盘确认，按 code|confirm|day，不随 seen 清空
    exitSent: new Set(), // 已推送过的持仓退出，按 code|exit|day，不随 seen 清空（21:00 跨日不能重推）
    ratioAnchor: new Map(), // code|signalDay → 主连/加权比价，首次确认后固化
    ratioJumpLogged: new Set(), // code|settledDay，夜盘比价异常只记一次
    gapLogged: new Set(), // code|entryDate|exitDate，跳空穿越止损日志去重
    startDate: null,   // 监控起点（早于此日入场的历史仓位不展示）
    confirmDay: null,  // 已完成收盘确认扫描的日期
    confirmedAt: 0,    // 最近一次收盘确认完成时间
    confirmed: [],     // 今日收盘确认（明日开盘入场）
    unconfirmed: [],   // 今日提醒过、但收盘未确认的品种及原因
    lastAlerts: [],
    recent: [],
    tasks: [],
    zeroLots: [],        // 信号成立但手数为 0（只提醒，不进入持仓）
    zeroAlerted: new Set(),
    backfilledKeys: new Set(), // 已确认是「补算」的仓位（跨重启保留标记）
    lastTickAt: 0,       // 上次运行 tick 的时间（判断重启后的补算仓位）
    profile: 'C1',       // 运行时定仓方案：C1 保守 / C3 小账户
    capRejected: [],     // 因组合上限被剔除的仓位
    manual: [],          // 用户手动确认的真实持仓（带买入价）
    manualClosed: [],    // 已平仓的手动持仓，供回顾验证
    skipped: [],         // 用户选择“不买入”的信号，键 code|day
    dirty: true,
    lastError: null,
    lastErrorSource: null,
    lastRefreshOk: null,
  }

  /**
   * 东财加权日线与报价接口的价格精度不一致（例如沪金日线 758.32，报价接口 f2=75832）。
   * 旧缓存里可能已经写入过这种被放大 10/100 倍的最后一根日线，先按与前收的异常倍数修回来，
   * 并把 updatedAt 清零，强制本轮重新拉一次正常精度的数据。
   */
  function normalizeBarScale(v, bars) {
    const factor = BAR_SCALE[v]
    if (!factor || !Array.isArray(bars) || !bars.length) return bars
    const last = bars[bars.length - 1]
    // 已归一化过就不要再乘；LI 当前原始值在 68 附近。
    if (!(last?.c > 0) || last.c >= 1000) return bars
    return bars.map((bar) => ({
      ...bar,
      o: Number.isFinite(bar.o) ? bar.o * factor : bar.o,
      h: Number.isFinite(bar.h) ? bar.h * factor : bar.h,
      l: Number.isFinite(bar.l) ? bar.l * factor : bar.l,
      c: Number.isFinite(bar.c) ? bar.c * factor : bar.c,
    }))
  }

  function sanitizeBarScales(bars) {
    const fixed = []
    for (const [v, list] of Object.entries(bars || {})) {
      if (!Array.isArray(list) || list.length < 2) continue
      const last = list[list.length - 1]
      const prev = list[list.length - 2]
      if (!last || !prev || !(prev.c > 0) || !(last.c > 0)) continue
      const ratio = last.c / prev.c
      // 期货单日涨跌不可能到 5 倍；命中只可能是报价接口的 10x/100x 精度污染
      if (!(ratio >= 5 && ratio <= 500)) continue
      const factor = ratio >= 50 ? 100 : 10
      for (const k of ['o', 'h', 'l', 'c']) {
        if (Number.isFinite(last[k])) last[k] = last[k] / factor
      }
      fixed.push(v)
    }
    return fixed
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (raw && raw.bars && typeof raw.bars === 'object') {
        state.bars = raw.bars
        let scaled = false
        for (const v of Object.keys(state.bars)) {
          const bars = state.bars[v]
          if (Array.isArray(bars)) {
            for (const bar of bars) {
              if (bar && !bar.source) bar.source = 'unknown'
            }
          }
          const normalized = normalizeBarScale(v, state.bars[v])
          if (normalized !== state.bars[v]) {
            state.bars[v] = normalized
            scaled = true
          }
        }
        if (Array.isArray(raw.replacedBars)) state.replacedBars = raw.replacedBars.slice(-1000)
        state.updatedAt = Number(raw.updatedAt) || 0
        if (sanitizeBarScales(state.bars).length) state.updatedAt = 0
        if (scaled) save()
      }
    } catch { /* 首次运行没有缓存 */ }
    // 监控起点：早于该日期入场的仓位视为历史，不计入持仓/不参与止损止盈提醒
    try {
      const raw = JSON.parse(fs.readFileSync(startPath, 'utf8'))
      if (raw && typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)) state.startDate = raw.date
    } catch { /* 没有起点文件＝全量回放 */ }
    // 上次运行时间：重启后 entryDate 晚于它的仓位视为「补算」，没有实时提醒
    try {
      const rt = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      state.lastTickAt = Number(rt?.lastTickAt) || 0
      state.refreshTriedAt = Number(rt?.refreshTriedAt) || 0
      state.lastRefreshAttemptAt = Number(rt?.lastRefreshAttemptAt) || 0
      state.lastRefreshSuccessAt = Number(rt?.lastRefreshSuccessAt) || 0
      state.closeRefreshAt = Number(rt?.closeRefreshAt) || 0
      state.refreshFailures = Number(rt?.refreshFailures) || 0
      state.pausedUntil = Number(rt?.pausedUntil) || 0
      if (rt?.lastRefreshOk === true || rt?.lastRefreshOk === false) state.lastRefreshOk = rt.lastRefreshOk
      if (Array.isArray(rt?.backfilledKeys)) state.backfilledKeys = new Set(rt.backfilledKeys.slice(-100))
      if (Array.isArray(rt?.confirmSent)) state.confirmSent = new Set(rt.confirmSent.slice(-500))
      if (Array.isArray(rt?.exitSent)) state.exitSent = new Set(rt.exitSent.slice(-500))
      if (Array.isArray(rt?.triggeredByDay)) {
        state.triggeredByDay = new Map(rt.triggeredByDay
          .filter((e) => Array.isArray(e) && typeof e[0] === 'string' && Array.isArray(e[1]))
          .slice(-5)
          .map(([day, list]) => [day, new Set(list.map(String).slice(0, 500))]))
      }
      if (Number(rt?.ratioAnchorVersion) === RATIO_ANCHOR_VERSION && rt?.ratioAnchor && typeof rt.ratioAnchor === 'object') {
        state.ratioAnchor = new Map(Object.entries(rt.ratioAnchor).slice(-500))
      }
      if (Array.isArray(rt?.ratioJumpLogged)) state.ratioJumpLogged = new Set(rt.ratioJumpLogged.slice(-200))
      if (Array.isArray(rt?.zeroAlerted)) state.zeroAlerted = new Set(rt.zeroAlerted.slice(-500))
      if (Array.isArray(rt?.gapLogged)) state.gapLogged = new Set(rt.gapLogged.slice(-500))
    } catch { /* 首次运行 */ }
    // 手动确认真实持仓（与策略回放分开，只有用户确认才进入这里）
    try {
      const raw = JSON.parse(fs.readFileSync(manualPath, 'utf8'))
      if (Array.isArray(raw?.positions)) state.manual = raw.positions
      if (Array.isArray(raw?.closed)) state.manualClosed = raw.closed.slice(-100)
      if (Array.isArray(raw?.skipped)) state.skipped = raw.skipped.slice(-200)
    } catch { /* 没有手动持仓文件 */ }
    bootAt = state.lastTickAt || 0
  }

  function saveManual() {
    try {
      fs.mkdirSync(path.dirname(manualPath), { recursive: true })
      fs.writeFileSync(manualPath, JSON.stringify({ positions: state.manual, closed: state.manualClosed.slice(-100), skipped: state.skipped.slice(-200) }, null, 2))
    } catch (err) {
      logger?.warn?.(`futures-radar: 手动持仓写入失败 ${String(err)}`)
    }
  }

  /** 记录被覆盖的原 bar；只做对账，不参与信号计算。 */
  function recordReplaced(code, oldBar, replacedBy) {
    if (!oldBar || !oldBar.date) return
    state.replacedBars.push({
      ...oldBar,
      code,
      source: oldBar.source || 'unknown',
      replacedAt: now().getTime(),
      replacedBy,
    })
    if (state.replacedBars.length > 1000) state.replacedBars = state.replacedBars.slice(-1000)
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({
        updatedAt: state.updatedAt,
        bars: state.bars,
        replacedBars: state.replacedBars.slice(-1000),
      }))
      fs.renameSync(tmp, file)
    } catch (err) {
      logger?.warn?.(`futures-radar: 趋势缓存写入失败 ${String(err)}`)
    }
  }

  function persistRuntime() {
    try {
      fs.writeFileSync(stateFile, JSON.stringify({
        lastTickAt: state.lastTickAt,
        refreshTriedAt: state.refreshTriedAt || 0,
        lastRefreshOk: state.lastRefreshOk,
        lastRefreshAttemptAt: state.lastRefreshAttemptAt || 0,
        lastRefreshSuccessAt: state.lastRefreshSuccessAt || 0,
        closeRefreshAt: state.closeRefreshAt || 0,
        refreshFailures: state.refreshFailures || 0,
        pausedUntil: state.pausedUntil || 0,
        backfilledKeys: Array.from(state.backfilledKeys || []).slice(-100),
        confirmSent: Array.from(state.confirmSent || []).slice(-500),
        exitSent: Array.from(state.exitSent || []).slice(-500),
        triggeredByDay: Array.from((state.triggeredByDay || new Map()).entries())
          .sort((a, b) => (a[0] < b[0] ? -1 : 1))
          .slice(-5)
          .map(([day, set]) => [day, Array.from(set)]),
        ratioAnchorVersion: RATIO_ANCHOR_VERSION,
        ratioAnchor: Object.fromEntries(Array.from(state.ratioAnchor || new Map()).slice(-500)),
        ratioJumpLogged: Array.from(state.ratioJumpLogged || []).slice(-200),
        zeroAlerted: Array.from(state.zeroAlerted || []).slice(-500),
        gapLogged: Array.from(state.gapLogged || []).slice(-500),
      }))
    } catch { /* 运行态写失败不影响主流程 */ }
  }

  /** 记录某交易日触发过的品种；只保留最近几天，收盘确认按日读取。 */
  function addTriggered(day, code) {
    const d = String(day || '')
    const c = String(code || '').toUpperCase()
    if (!d || !c) return
    let set = state.triggeredByDay.get(d)
    if (!set) {
      set = new Set()
      state.triggeredByDay.set(d, set)
    }
    if (!set.has(c) && set.size < 500) set.add(c)
    if (state.triggeredByDay.size > 5) {
      const keep = Array.from(state.triggeredByDay.keys()).sort().slice(-5)
      for (const key of Array.from(state.triggeredByDay.keys())) {
        if (!keep.includes(key)) state.triggeredByDay.delete(key)
      }
    }
  }

  /**
   * 用当天日志恢复去重键；另外读一份手动抑制表。
   * 插件重载后内存集合是空的，不种种子就会把当天提醒重复写一遍。
   * 清空日志时把"已触发过"的键写进抑制表，可以做到「只从此刻开始检测新信号」。
   */
  function seedSeen() {
    const days = new Set([today(), closedTradingDay(now())].filter(Boolean))
    let text = ''
    try {
      text = fs.readFileSync(journal?.file || '', 'utf8')
    } catch {
      text = ''
    }
    const ratioSeen = new Set()
    for (const line of text.split('\n')) {
      if (!line.includes('"type":"trend"')) continue
      try {
        const ev = JSON.parse(line)
        if (ev?.kind === 'confirm' && ev.code && ev.day) {
          state.confirmSent.add(`${ev.code}|confirm|${ev.day}`)
          // 新日志有 ratio 字段时以它为准；旧日志没有 ratio，只在缺锚点时用价格反推
          const anchorKey = `${ev.code}|${ev.day}`
          const logRatio = Number(ev.ratio)
          if (logRatio > 0.8 && logRatio < 1.25) {
            state.ratioAnchor.set(anchorKey, logRatio)
            ratioSeen.add(anchorKey)
          } else if (!ratioSeen.has(anchorKey) && !state.ratioAnchor.has(anchorKey) &&
            Number(ev.price) > 0 && Number(ev.close) > 0) {
            const r = Number(ev.price) / Number(ev.close)
            if (r > 0.8 && r < 1.25) {
              state.ratioAnchor.set(anchorKey, r)
              ratioSeen.add(anchorKey)
            }
          }
        }
        if (ev?.kind === 'zero-lot' && ev.code && ev.entryDate) {
          state.zeroAlerted.add(`${ev.code}|${ev.entryDate}`)
        }
        if (ev?.kind === 'trigger' && ev.code && ev.day) addTriggered(ev.day, ev.code)
        if (days.has(ev?.day) && ev.code && ev.kind) state.seen.add(`${ev.code}|${ev.kind}|${ev.day}`)
      } catch {
        /* 坏行跳过 */
      }
    }
    try {
      const raw = JSON.parse(fs.readFileSync(suppressPath, 'utf8'))
      if (raw?.day === today() && Array.isArray(raw.keys)) {
        for (const k of raw.keys) {
          if (!String(k).includes('|pre|')) state.seen.add(String(k))
        }
      }
    } catch {
      /* 没有抑制表 */
    }
  }

  /** 从当天日志恢复「最近提醒」，供设置页展示 */
  function seedRecent() {
    const days = new Set([today(), closedTradingDay(now())].filter(Boolean))
    const out = []
    const confirmSeen = new Set()
    let text = ''
    try {
      text = fs.readFileSync(journal?.file || '', 'utf8')
    } catch {
      return
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"type":"trend"')) continue
      try {
        const ev = JSON.parse(line)
        if (!days.has(ev?.day)) continue
        if (ev.kind === 'confirm') {
          const key = `${ev.code}|${ev.day}`
          if (confirmSeen.has(key)) continue
          confirmSeen.add(key)
        }
        if (ev.kind === 'ratio_jump') continue
        out.push({ at: ev.at, kind: ev.kind, code: ev.code, name: ev.name, dir: ev.dir, price: ev.price, text: ev.text, day: ev.day })
      } catch {
        /* 坏行跳过 */
      }
    }
    state.recent = out.slice(-50)
  }

  async function refreshDaily() {
    if (state.refreshing) return state.refreshing
    state.refreshing = (async () => {
      const end = now()
      const fullBegin = new Date(end)
      fullBegin.setDate(fullBegin.getDate() - 900)
      const targets = codes.filter((c) => {
        const v = varietyOf(c)
        return /^[A-Za-z]+$/.test(v) && !['IC', 'IF', 'IH', 'IM', 'T', 'TF', 'TL', 'TS'].includes(v.toUpperCase())
      })
      let changed = 0
      let failed = 0
      let errors = []
      const pending = []
      const todayKey = ymd(end)
      // 只有「今天已经完整刷新过且收盘数据已定稿」才跳过；盘中 11:20 的当天快照不能算新鲜，
      // 否则 15:15 收盘确认会永远拿不到收盘那根日线。
      const todaySettledAt = Date.parse(`${todayKey}T15:10:00+08:00`)
      const todaySettled = Number(state.updatedAt || 0) >= todaySettledAt && state.lastRefreshOk === true
      // 收盘后优先用 futsseapi 的全市场快照补「当天这一根」：
      // 一次 5 个交易所请求，替代 70 个品种逐条打 push2his，压低反爬风险。
      let snapshot = null
      const targetDay = closedTradingDay(end)
      const endMinutes = end.getHours() * 60 + end.getMinutes()
      if (allowQuoteFallback && endMinutes >= 15 * 60 + 15) {
        try {
          const snap = await fetchMarketDaily()
          if (snap?.bars?.size && snap.date === targetDay) snapshot = snap
        } catch { /* 快照失败时退回 push2his 逐品种 */ }
      }
      const queue = targets.slice()
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const worker = async () => {
        while (queue.length) {
          const code = queue.shift()
          const v = varietyOf(code)
          // 增量：已有完整历史时只拉最近 30 天再合并；没有缓存才拉 900 天
          const prev = state.bars[v]
          const snapBar = snapshot?.bars?.get(v)
          if (snapBar && prev && prev.length >= TREND_DEFAULTS.warmup && snapBar.date === targetDay) {
            const last = prev[prev.length - 1]
            // 只允许“至少覆盖已有同日 bar”的快照替换末根：成交量和高低点都不能回退。
            // 否则 15:15 时拿到的半截快照会把已经更完整的盘中/收盘 bar 改坏。
            const sameDay = last && snapBar.date === last.date
            const coversLast = !sameDay || (
              Number(snapBar.v) >= Number(last.v) &&
              Number(snapBar.h) >= Number(last.h) &&
              Number(snapBar.l) <= Number(last.l)
            )
            if (!last || snapBar.date > last.date || (sameDay && coversLast)) {
              if (sameDay) recordReplaced(code, last, 'snapshot')
              state.bars[v] = sameDay
                ? [...prev.slice(0, -1), snapBar]
                : mergeBars(prev, [snapBar])
              changed += 1
              continue
            }
          }
          // 已拿到今天的品种不再重复请求：东财对批量抓取敏感，
          // 全量重拉会把配额浪费在已更新的品种上，并把真正缺数据的挤到后面。
          if (todaySettled && prev?.length && prev[prev.length - 1].date >= todayKey) continue
          let begin = fullBegin
          if (prev && prev.length >= TREND_DEFAULTS.warmup) {
            const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(prev[prev.length - 1]?.date || ''))
            if (m) {
              const b = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
              b.setDate(b.getDate() - 30)
              if (b > fullBegin) begin = b
            }
          }
          // 2 并发、间隔 1.5–3 秒 + 抖动：东财对批量抓取敏感，宁可慢一点
          await sleep(1500 + Math.random() * 1500)
          const since = prev?.[prev.length - 1]?.date
          try {
            const bars = normalizeBarScale(v, await fetchBars(v.toLowerCase(), { begin: ymd(begin), end: ymd(end), since }))
            if (bars && bars.length) {
              if (prev) {
                const last = prev[prev.length - 1]
                if (last && bars.some((b) => b.date === last.date)) recordReplaced(code, last, 'kline')
                state.bars[v] = mergeBars(prev, bars)
                changed++
              } else if (bars.length > TREND_DEFAULTS.warmup) {
                state.bars[v] = bars
                changed++
              }
            }
          } catch (err) {
            // K 线接口被限流时，报价接口通常还能拿到当天这一根；已有历史时用它补今天，
            // 避免整个品种因为没有历史增量而卡在昨天。
            const lastBar = prev?.[prev.length - 1]
            const fallback = allowQuoteFallback && lastBar ? await fetchQuoteBar(v.toLowerCase()) : null
            // 关键：收盘后缓存里可能已经有一根「当天盘中」的旧日线（例如 11:20 的快照）。
            // 如果只接受 date 更新的 bar，这根 11:20 的旧值会一直挡住当天收盘数据，收盘确认永远 pending。
            // 同一天时用报价接口的结果覆盖最后一根；跨天时正常追加。
            if (fallback && fallback.date >= lastBar.date) {
              // 报价接口的 f2/f17/f18 是按最小价位放大的整数（沪金 ×100、焦炭/集运 ×10），
              // 而日线接口是真实价格。用「报价前收 ÷ 历史前收」把当天这根换算回日线口径，
              // 否则一根 75832 的黄金会算出几百万的“一手所需权益”。
              const refClose = fallback.date === lastBar.date
                ? prev[prev.length - 2]?.c
                : lastBar.c
              const scale = Number.isFinite(fallback.prevClose) && refClose > 0
                ? fallback.prevClose / refClose
                : 1
              if (Number.isFinite(scale) && scale > 0) {
                for (const k of ['o', 'h', 'l', 'c']) {
                  if (Number.isFinite(fallback[k])) fallback[k] = fallback[k] / scale
                }
              }
              delete fallback.prevClose
              if (fallback.date === lastBar.date) recordReplaced(code, lastBar, 'quote')
              state.bars[v] = fallback.date === lastBar.date
                ? [...prev.slice(0, -1), fallback]
                : mergeBars(prev, [fallback])
              changed++
            } else {
              const reason = String(err?.message || err)
              if (!lastBar) {
                // 新上市品种还没有任何历史（如 LI0）。东财日线被反爬/冷却时，
                // 报价接口也无法补出可回放的连续序列；这属于「等待历史」，
                // 不能算全局刷新失败，否则一个新品会把整轮刷新和熔断拖死。
                pending.push({ code, at: now().getTime(), reason })
              } else {
                state.lastError = reason
                state.lastErrorSource = 'refresh'
                errors.push({ code, at: now().getTime(), reason })
                failed += 1
              }
            }
          }
        }
      }
      await Promise.all(Array.from({ length: 2 }, worker))
      // push2his K 线被反爬时，不再逐个品种用报价接口硬顶；
      // 先用 futsseapi 的全市场快照合成「当天这一根」，一次请求补齐所有已有历史品种。
      // 这只补当日，不伪造历史；没有历史的品种仍然进入待历史。
      if (failed > 0 && allowQuoteFallback) {
        try {
          const snap = await fetchMarketDaily()
          const filled = new Set()
          for (const code of targets) {
            const v = varietyOf(code)
            const prev = state.bars[v]
            const bar = snap?.bars?.get(v)
            if (!prev || prev.length < TREND_DEFAULTS.warmup || !bar) continue
            const last = prev[prev.length - 1]
            if (!last || bar.date < last.date) continue
            if (bar.date === last.date) recordReplaced(code, last, 'snapshot')
            state.bars[v] = bar.date === last.date
              ? [...prev.slice(0, -1), bar]
              : mergeBars(prev, [bar])
            changed += 1
            filled.add(code)
          }
          if (filled.size) {
            errors = errors.filter((e) => !filled.has(e.code))
            failed = Math.max(0, failed - filled.size)
          }
        } catch { /* 快照也失败时保留原错误，交给退避 */ }
      }
      state.lastRefreshAttemptAt = now().getTime()
      state.refreshErrors = errors.slice(-30)
      state.pendingHistory = pending.slice(-30)
      state.lastRefreshOk = failed === 0
      if (failed === 0) {
        state.lastRefreshSuccessAt = state.lastRefreshAttemptAt
        state.refreshErrors = []
      }
      if (failed === 0 && state.lastErrorSource === 'refresh') {
        state.lastError = null
        state.lastErrorSource = null
      }
      state.loadedAt = Date.now()
      // 只有真的拿到过数据才推进 updatedAt；全部失败时保持旧时间戳，收盘守卫就不会被绕过
      if (changed) {
        state.updatedAt = now().getTime()
        save()
      }
      state.dirty = true
      state.refreshing = null
    })()
    return state.refreshing
  }

  /** 重建持仓、监控位与明日任务 */
  function rebuild() {
    const levels = new Map()
    const names = new Map()
    const rawTasks = []
    const zeroCandidates = []
    // 先给任务算手数：0 手不占组合名额，让后面的可执行品种补位
    const sizeTask = (t, row, stopCfg, sizeCfg = stopCfg) => {
      const mult = multipliers.contracts[varietyOf(t.code)]
      if (!(equity > 0) || !mult || !t.dir) {
        const reason = !(equity > 0) ? '账户权益未设置' : !mult ? '缺少合约乘数' : '方向无效'
        return { ...t, lots: 0, unallocatable: true, allocReason: reason }
      }
      const stop = stopLevel(row, { dir: t.dir, entryPrice: row.c }, stopCfg)
      const size = positionLots({ entryPrice: row.c, stopPrice: stop, equity, riskPct: sizeCfg.riskPct, maxWeightPct: sizeCfg.maxWeightPct, multiplier: mult })
      const lots = size?.lots ?? 0
      return {
        ...t,
        lots,
        entryRef: row.c,
        stop,
        multiplier: mult,
        ...(lots > 0 ? {} : { unallocatable: true, allocReason: '当前权益/风险预算不足' }),
      }
    }
    const lastRows = new Map()
    let illiquid = 0
    let lastDate = null
    const enabled = (Array.isArray(state.strategies) ? state.strategies : DEFAULT_STRATEGY_KEYS)
      .filter((key) => !!STRATEGIES[key])
    if (!enabled.length) enabled.push('breakout')

    for (const code of codes) {
      const v = varietyOf(code)
      const bars = state.bars[v]
      if (!bars || bars.length < TREND_DEFAULTS.warmup) continue
      const name = catalogByCode?.get?.(code)?.label || catalogByCode?.get?.(code)?.name || v
      names.set(code, name)
      const sector = sectorOf ? sectorOf(code) : '其他'

      const series = computeSeries(bars, activeCfg)
      lastDate = series[series.length - 1].date
      // 流动性门槛：近 20 日均量不足的品种不监控（不提示、不开仓）
      if (!liquidityOk(series, activeCfg, v)) { illiquid += 1; continue }
      lastRows.set(code, series[series.length - 1])
      state.prevClose.set(code, series[series.length - 2]?.c ?? NaN)
      const lv = buildMonitorLevels(series, activeCfg)
      if (lv) levels.set(code, { ...lv, code, name, sector })
    }

    // 只用真实（手动确认）持仓判断持有和暴露；策略回放不再生成自动仓位。
    const manualExposure = (state.manual || []).map((p) => {
      const mult = Number(p.multiplier) || multipliers.contracts[varietyOf(p.code)] || 0
      return {
        ...p, manual: true, lots: Number(p.lots) || 0, multiplier: mult,
        // 手动仓的入场价/止损价都是主连真实口径，不要再用加权最新价混算。
        entryRef: p.entryPrice, stop: p.stopPrice, sector: p.sector || (sectorOf ? sectorOf(p.code) : '其他'),
      }
    })
    state.capRejected = []
    state.zeroLots = []
    state.levels = levels
    state.names = names
    state.illiquid = illiquid
    state.lastDate = lastDate
    // 只用真实（手动确认）持仓判断持有；策略回放仓不再进入任务/组合判断。
    const held = new Set((state.manual || []).map((p) => p.code))
    // 跳过记录按“确认日”存；夜盘 21:00 后 today() 已是下一交易日，不能拿它比对。
    const taskDay = state.confirmDay || state.lastDate || today()
    const skippedToday = (code) => (state.skipped || []).includes(`${code}|${taskDay}`)
    const taskCodes = new Set(rawTasks.filter((t) => t.action === 'open' && !skippedToday(t.code)).map((t) => t.code))
    // 当前真实空仓时，用各策略最新一根 K 线的信号补开仓任务；已拒绝/跳过的不占名额。
    for (const [code, row] of lastRows) {
      if (held.has(code) || taskCodes.has(code) || skippedToday(code)) continue
      const v = varietyOf(code)
      const bars = state.bars[v]
      if (!Array.isArray(bars) || !bars.length) continue
      for (const key of enabled) {
        const def = STRATEGIES[key]
        if (!def) continue
        const cfg = def.seriesCfg(activeCfg)
        const seriesS = key === 'breakout' ? computeSeries(bars, activeCfg) : computeSeries(bars, cfg)
        if (seriesS.length === 0) continue
        const sector = sectorOf ? sectorOf(code) : '其他'
        // 与回测/CLI 同一状态机：只有 replay 推到最后一根仍判断“可开仓”时才出任务，
        // 避免回测已经有仓、实盘却只因最后一根又出现信号而重复开仓。
        const planned = planVariety(seriesS, {
          cfg,
          channel: def.channel,
          sector,
          fromDate: state.startDate || null,
        })
        if (!planned || planned.action !== 'open') continue
        const task = {
          ...planned,
          code, name: names.get(code) || code, sector, strategy: key, action: 'open',
          reason: planned.reason || (key === 'breakout' ? (planned.dir > 0 ? '通道突破做多' : '通道突破做空') : '暴跌反弹做多'),
          vr: seriesS[seriesS.length - 1].vr,
          close: seriesS[seriesS.length - 1].c,
          atrPct: seriesS[seriesS.length - 1].atrPct,
        }
        const sized = sizeTask(task, seriesS[seriesS.length - 1], cfg, activeCfg)
        if (sized.lots === 0) { zeroCandidates.push(sized); continue }
        rawTasks.push(sized)
        taskCodes.add(code)
        break
      }
    }

    // 共享任务：只产出开仓任务；同品种多策略同向合并，反向视为策略冲突。
    const merged = new Map()
    const strategyConflicts = []
    for (const t of rawTasks.filter((t) => t.action === 'open' && !skippedToday(t.code))) {
      if ((state.manual || []).some((p) => p.code === t.code)) continue
      const prev = merged.get(t.code)
      if (!prev) {
        merged.set(t.code, { ...t, strategies: t.strategy ? [t.strategy] : [] })
        continue
      }
      if (prev.dir === t.dir) {
        prev.strategies = Array.from(new Set([...(prev.strategies || []), ...(t.strategy ? [t.strategy] : [])]))
        if ((Number(t.vr) || 0) > (Number(prev.vr) || 0)) {
          const strategies = prev.strategies
          Object.assign(prev, t, { strategies })
        }
        continue
      }
      strategyConflicts.push({
        ...t,
        reject: `策略冲突：${(prev.strategies || [prev.strategy]).join('/')} 看 ${prev.dir > 0 ? '多' : '空'}，${t.strategy || '策略'} 看 ${t.dir > 0 ? '多' : '空'}`,
      })
      merged.delete(t.code)
    }
    const plannedTasks = [...merged.values()]
    // 宿主任务与 CLI 同源：都过 buildPlan（并发/板块上限），再统一过资金/真实仓准入
    const openVars = manualExposure.map((p) => ({ code: p.code, sector: p.sector, dir: p.dir }))
    const plan = buildPlan(plannedTasks, openVars, activeCfg)
    const capitalPlan = admitExposure(
      plan.accepted.filter((t) => t.action === 'open'),
      manualExposure,
      activeCfg,
      equity,
    )
    const acceptedTasks = plan.accepted.filter((t) => t.action !== 'open' || capitalPlan.accepted.includes(t))
    state.tasks = acceptedTasks
    state.rejectedTasks = [...plan.rejected, ...strategyConflicts, ...capitalPlan.rejected]
    state.capRejected = capitalPlan.rejected
    state.zeroLots = zeroCandidates.map((p) => ({
      ...p,
      entryDate: p.entryDate || p.day || state.lastDate || today(),
      entryPrice: p.entryPrice ?? p.entryRef,
      stopPrice: p.stopPrice ?? p.stop,
      reason: '当前权益/风险预算不足，装不下 1 手',
    }))
    state.dirty = false
  }

  /** 主入口：每次轮询调用 */
  /** 收盘后（15:15 起、且日线在 15:10 后刷新过）才做「收盘确认」扫描，一天一次 */
  // 动态刷新间隔：盘中（含夜盘）2 小时；收盘定稿窗口（15:00–18:00）30 分钟；其余 4 小时；
  // 周末不刷；但本交易日的收盘确认还没完成时，周末仍按 4 小时补数据
  const refreshIntervalMs = (d = now()) => {
    // 收盘确认还挂着（数据未定稿）时，保持 30 分钟节奏，尽快补上
    if (state.confirmPending) return REFRESH_MS
    if (isMarketOpen(d)) return SESSION_REFRESH_MS
    const wd = d.getDay()
    const m = d.getHours() * 60 + d.getMinutes()
    if (wd === 0 || wd === 6) {
      return state.confirmDay === closedTradingDay(d) ? Infinity : 4 * 60 * 60 * 1000
    }
    if (m >= 15 * 60 && m <= 18 * 60) return REFRESH_MS
    return 4 * 60 * 60 * 1000
  }
  const backoffMs = (n) => Math.min(REFRESH_MS * Math.pow(2, Math.max(0, n - 1)), 6 * 60 * 60 * 1000)
  /** 下一个工作日 15:15（按 2026–2027 节假日表；越界只跳周末，仅用于 UI 预计时间）。 */
  const nextCloseWindow = (d = now()) => {
    const cursor = new Date(d)
    for (let i = 0; i < 8; i += 1) {
      const candidate = new Date(cursor)
      candidate.setHours(15, 15, 0, 0)
      const wd = candidate.getDay()
      if (candidate.getTime() > d.getTime() && wd >= 1 && wd <= 5) return candidate.getTime()
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
    }
    return null
  }
  /** 下一次日线刷新的预计时间；已确认且无计划时返回下一个收盘窗口。 */
  const nextRefreshAt = () => {
    const t = now().getTime()
    if (state.pausedUntil && state.pausedUntil > t) return state.pausedUntil
    const target = closedTradingDay(now())
    const lastDate = state.lastDate || Object.values(state.bars).reduce(
      (latest, bars) => (bars?.length && bars[bars.length - 1].date > (latest || '') ? bars[bars.length - 1].date : latest),
      null,
    )
    const settledAt = target ? Date.parse(`${target}T15:10:00+08:00`) : NaN
    const closeDataReady = target !== null && lastDate >= target && Number(state.updatedAt || 0) >= settledAt
    // 日线已经定稿：不再按 2h/4h 反复扫描，下一次只等下一个 15:15 收盘窗口。
    if (closeDataReady) return nextCloseWindow(now())
    const minutes = now().getHours() * 60 + now().getMinutes()
    if (minutes >= 15 * 60 + 15 && minutes < 21 * 60) {
      const retry = state.refreshFailures ? Math.max(2 * 60 * 1000, backoffMs(state.refreshFailures)) : 2 * 60 * 1000
      return Math.max(t, Number(state.closeRefreshAt || 0) + retry)
    }
    const interval = refreshIntervalMs()
    if (!Number.isFinite(interval)) return nextCloseWindow(now())
    const wait = state.refreshFailures ? backoffMs(state.refreshFailures) : interval
    const base = Number(state.refreshTriedAt || 0) || Number(state.updatedAt || 0) || t
    return Math.max(t, base + wait)
  }

  const isMarketOpen = (d = now()) => {
    const wd = d.getDay() // 0=周日 … 6=周六
    const m = d.getHours() * 60 + d.getMinutes()
    const daySession = wd >= 1 && wd <= 5 && ((m >= 9 * 60 && m < 11 * 60 + 30) || (m >= 13 * 60 + 30 && m < 15 * 60))
    const nightHead = wd >= 1 && wd <= 5 && m >= 21 * 60
    const nightTail = wd >= 2 && wd <= 6 && m < 2 * 60 + 30 // 周五夜盘延续到周六凌晨
    return daySession || nightHead || nightTail
  }

  function whyNotConfirmed(row) {
    if (!(row.c > row.hh || row.c < row.ll)) return '收盘收回通道内'
    if (!(row.vr >= activeCfg.volRatio)) return `量比 ${Number(row.vr).toFixed(2)} < ${activeCfg.volRatio}`
    const long = row.c > row.hh
    if (long ? !(row.ma20 > row.ma60) : !(row.ma20 < row.ma60)) return '均线方向不符'
    if (long ? !(row.trix > row.trixSig && row.trix > 0) : !(row.trix < row.trixSig && row.trix < 0)) return 'TRIX 未确认'
    return '条件不满足'
  }

  function confirmSweep(day, ratioOf = () => 1) {
    const confirmed = []
    const enabled = (Array.isArray(state.strategies) ? state.strategies : DEFAULT_STRATEGY_KEYS)
    const canBreakout = enabled.includes('breakout')
    const canRebound = enabled.includes('rebound')
    // 触发集合用按日持久化的完整列表，不能用 recent（只有 50 条，会被后来的提醒挤掉）
    const noted = new Set([
      ...(state.triggeredByDay.get(day) || []),
      ...state.recent.filter((a) => a.day === day && a.kind === 'trigger').map((a) => a.code),
    ])
    const unconfirmed = []
    const taskOf = (code, channel) => (state.tasks || []).find((t) =>
      t.code === code && (t.channel || 'main') === channel && (t.action === 'open' || t.action === 'reverse'))
    const rejectedOf = (code, channel) => (state.rejectedTasks || []).find((t) =>
      t.code === code && (t.channel || 'main') === channel)
    const zeroOf = (code, channel) => (state.zeroLots || []).find((p) =>
      p.code === code && (p.channel || 'main') === channel)
    const pushUnconfirmed = (item) => {
      const channel = item.channel || 'main'
      if (!unconfirmed.some((u) => u.code === item.code && (u.channel || 'main') === channel)) {
        unconfirmed.push({ ...item, channel })
      }
    }
    const acceptanceOf = (code, channel) => {
      const openTask = taskOf(code, channel)
      if (openTask) return { accepted: true, reject: null, openTask }
      if ((state.manual || []).some((p) => p.code === code)) {
        return { accepted: false, reject: '真实持仓已持有，不加仓', openTask: null }
      }
      if ((state.skipped || []).includes(`${code}|${day}`)) {
        return { accepted: false, reject: '已选择不买入（本次跳过）', openTask: null }
      }
      const rejected = rejectedOf(code, channel)
      if (rejected?.reject) return { accepted: false, reject: rejected.reject, openTask: null }
      const zero = zeroOf(code, channel)
      if (zero) {
        return {
          accepted: false,
          reject: `0 手（${zero.allocReason || zero.reason || '当前权益/风险预算不足'}）`,
          openTask: null,
        }
      }
      return { accepted: false, reject: '未进入明日开仓计划（组合层）', openTask: null }
    }
    const makeConfirmed = ({ code, name, row, sig, channel, strategy, strategies, cfg }) => {
      const { accepted: baseAccepted, reject: baseReject, openTask } = acceptanceOf(code, channel)
      const mult = multipliers.contracts[varietyOf(code)] || null
      const r = ratioOf(code, day)
      // 手数按主连等价价算（加权价 × 比价），与真实成交口径一致
      const estStop = roundPrice(stopLevel(row, { dir: sig, entryPrice: row.c }, cfg) * r, code)
      const entryMain = roundPrice(row.c * r, code)
      const size = equity > 0 && mult
        ? positionLots({ entryPrice: entryMain, stopPrice: estStop, equity, riskPct: activeCfg.riskPct, maxWeightPct: activeCfg.maxWeightPct, multiplier: mult })
        : null
      let accepted = baseAccepted
      let reject = baseReject
      if (!size || size.lots === 0) {
        accepted = false
        reject = !mult ? '无法定仓：缺少合约乘数'
          : !(equity > 0) ? '无法定仓：账户权益未设置'
            : '0 手（当前权益/风险预算不足）'
      }
      // 明日开盘前先给出可执行的参考三价：开仓参考、止损、2R 止盈
      const risk = Math.abs(entryMain - estStop)
      const tp = roundPrice(sig > 0 ? entryMain + 2 * risk : entryMain - 2 * risk, code)
      const riskYuan = size?.lots && mult ? risk * mult * size.lots : null
      const riskPerLot = mult ? risk * mult : null
      const requiredEquity = riskPerLot && activeCfg.riskPct > 0 ? riskPerLot / (activeCfg.riskPct / 100) : null
      return {
        code, name, day, dir: sig, channel, strategy,
        strategies: openTask?.strategies || strategies, close: row.c, closeMain: entryMain, vr: row.vr, multiplier: mult,
        entryRef: entryMain, stop: estStop, tp, risk, riskYuan, estStop, ratio: r, lots: size?.lots ?? 0,
        riskPerLot, requiredEquity, riskPct: riskPerLot && equity > 0 ? (riskPerLot / equity) * 100 : null,
        accepted, reject,
      }
    }
    const notNewOpen = (inspected, row) => {
      if (inspected.stoppedToday) {
        return {
          kind: 'stopped',
          reason: `今日盘中已止损（${inspected.stoppedToday.exitDate || day}），不重复开仓`,
        }
      }
      if (inspected.planned?.action === 'reverse' && inspected.held) {
        return {
          kind: 'reverse',
          reason: `已有前序信号 ${inspected.held.signalDate || '日期未知'}（${inspected.held.dir > 0 ? '多' : '空'}），本次为平仓反手信号，不是新开仓信号`,
        }
      }
      if (inspected.held) {
        return {
          kind: 'holding',
          reason: `已有前序信号 ${inspected.held.signalDate || '日期未知'}（${inspected.held.dir > 0 ? '多' : '空'}）并在 ${inspected.held.entryDate || '次日'} 入场，策略状态为持有；本次不是新开仓信号`,
        }
      }
      if (inspected.daysSinceLastSignal != null && !inspected.dedupeOk) {
        const remain = Math.max(0, inspected.dedupeDays - inspected.daysSinceLastSignal)
        return {
          kind: 'dedupe',
          reason: `信号去重：上次信号 ${inspected.lastSignalDate || '日期未知'}，距今 ${inspected.daysSinceLastSignal} 个交易日，窗口 ${inspected.dedupeDays} 日（还差 ${remain} 个交易日）`,
        }
      }
      return { kind: 'rule', reason: '策略状态机未判定为新开仓信号' }
    }
    for (const code of codes) {
      const v = varietyOf(code)
      const bars = state.bars[v]
      if (!bars || bars.length < TREND_DEFAULTS.warmup) continue
      const name = catalogByCode?.get?.(code)?.label || catalogByCode?.get?.(code)?.name || v
      // 该品种自己的末根不是今天 → 数据未定稿：不确认，但要显式列出，避免「有任务没确认」的静默分裂
      if (bars[bars.length - 1].date !== day) {
        const hasTask = state.tasks.some((t) => t.code === code && (t.action === 'open' || t.action === 'reverse'))
        if (noted.has(code) || hasTask) {
          pushUnconfirmed({ code, name, kind: 'data', reason: `日线未定稿（末根 ${bars[bars.length - 1].date}）` })
        }
        continue
      }
      const series = computeSeries(bars, activeCfg)
      if (!liquidityOk(series, activeCfg, v)) continue
      const row = series[series.length - 1]
      const sector = sectorOf ? sectorOf(code) : '其他'
      let breakoutConfirmed = false
      if (canBreakout) {
        const inspected = diagnoseVariety(series, {
          cfg: activeCfg, channel: 'main', sector, fromDate: state.startDate || null,
        })
        if (inspected.planned?.action === 'open') {
          breakoutConfirmed = true
          confirmed.push(makeConfirmed({
            code, name, row, sig: inspected.planned.dir, channel: 'main', strategy: 'breakout',
            strategies: ['breakout'], cfg: activeCfg,
          }))
        } else if (inspected.rawSignal) {
          const detail = notNewOpen(inspected, row)
          pushUnconfirmed({
            code, name, channel: 'main', kind: detail.kind, reason: detail.reason,
            dir: inspected.rawSignal, lastSignalDate: inspected.lastSignalDate,
            daysSinceLastSignal: inspected.daysSinceLastSignal, dedupeDays: inspected.dedupeDays,
          })
        } else if (noted.has(code)) {
          pushUnconfirmed({ code, name, channel: 'main', kind: 'rule', reason: whyNotConfirmed(row) })
        }
      }
      // 辅2 反弹开仓不在 trigger 链里，但任务链会开仓，确认清单必须覆盖
      if (canRebound && !breakoutConfirmed) {
        const seriesR = computeSeries(bars, REBOUND_CONFIG)
        const rowR = seriesR[seriesR.length - 1]
        const inspectedR = diagnoseVariety(seriesR, {
          cfg: REBOUND_CONFIG, channel: 'rebound', sector, fromDate: state.startDate || null,
        })
        if (inspectedR.planned?.action === 'open') {
          confirmed.push(makeConfirmed({
            code, name, row: rowR, sig: inspectedR.planned.dir, channel: 'rebound', strategy: 'rebound',
            strategies: ['rebound'], cfg: REBOUND_CONFIG,
          }))
        } else if (inspectedR.rawSignal && (taskOf(code, 'rebound') || rejectedOf(code, 'rebound') || zeroOf(code, 'rebound'))) {
          const detail = notNewOpen(inspectedR, rowR)
          pushUnconfirmed({
            code, name, channel: 'rebound', kind: detail.kind, reason: detail.reason,
            dir: inspectedR.rawSignal, lastSignalDate: inspectedR.lastSignalDate,
            daysSinceLastSignal: inspectedR.daysSinceLastSignal, dedupeDays: inspectedR.dedupeDays,
          })
        }
      }
    }
    // 统一按量比给出观察优先级（rank=1 最强），与组合层排序口径一致
    confirmed.sort((a, b) => (Number(b.vr) || 0) - (Number(a.vr) || 0))
    confirmed.forEach((c, i) => { c.rank = i + 1 })
    state.confirmed = confirmed
    state.unconfirmed = unconfirmed
    state.confirmDay = day
    persistRuntime()
  }

  /** 刷新完成后统一结算失败/熔断，并让下一次 tick 重建。 */
  function finishRefresh() {
    if (state.lastRefreshOk === true) {
      state.refreshFailures = 0
      state.pausedUntil = 0
    } else {
      state.refreshFailures = (state.refreshFailures || 0) + 1
      if (state.refreshFailures >= BREAKER_AFTER) {
        state.pausedUntil = now().getTime() + breakerMs(state.refreshFailures)
      }
    }
    state.dirty = true
    state.refreshing = null
    persistRuntime()
  }

  async function tick(opts = {}) {
    const nextEquity = Number(opts.equity)
    if (Number.isFinite(nextEquity) && nextEquity >= 0 && nextEquity !== equity) {
      equity = nextEquity
      state.confirmDay = null // 权益变了，确认手数要重算
      state.dirty = true
    }
    if (Number.isFinite(Number(opts.riskPct)) && Number(opts.riskPct) > 0) riskPct = Number(opts.riskPct)
    if (RUNTIME_PROFILE_KEYS.includes(opts.profile) && opts.profile !== state.profile) {
      state.profile = opts.profile
      state.confirmDay = null // 方案变了，确认手数要重算
      state.dirty = true
    }
    if (opts.strategies != null) {
      const raw = Array.isArray(opts.strategies) ? opts.strategies : String(opts.strategies).split(',')
      const next = raw.map((s) => String(s).trim()).filter((s) => !!STRATEGIES[s])
      const chosen = next.length ? Array.from(new Set(next)) : ['breakout']
      if (chosen.join('|') !== (state.strategies || []).join('|')) {
        state.strategies = chosen
        state.confirmDay = null // 启用策略变了，共享确认要重算
        state.dirty = true
      }
    }
    const prof = SIZING_PROFILES[state.profile] || SIZING_PROFILES.C1
    activeCfg = { ...TREND_DEFAULTS, ...prof }
    if (Number.isFinite(Number(opts.riskPct)) && Number(opts.riskPct) > 0) activeCfg.riskPct = Number(opts.riskPct)
    const day = today()
    if (day !== state.seenDay) { state.seen.clear(); state.seenDay = day }

    const paused = !!state.pausedUntil && now().getTime() < state.pausedUntil
    const interval = refreshIntervalMs()
    const refreshable = (c) => {
      const v = varietyOf(c)
      return /^[A-Za-z]+$/.test(v) && !['IC', 'IF', 'IH', 'IM', 'T', 'TF', 'TL', 'TS'].includes(v.toUpperCase())
    }
    // 日线只在「上一交易日的收盘数据还没拿到」时抓；盘中不再按 2 小时做全量扫描。
    // 已经进入「待历史」的新品种不反复触发，避免一个没有 K 线的新品种把反爬冷却拖起来。
    const pendingCodes = new Set((state.pendingHistory || []).map((e) => e.code))
    const bootstrapNeeded = codes.some((c) => {
      if (!refreshable(c)) return false
      const v = varietyOf(c)
      const bars = state.bars[v]
      return (!bars || bars.length < TREND_DEFAULTS.warmup) && !pendingCodes.has(c)
    })
    // 收盘确认窗口：15:15 后若数据仍是 15:10 前的快照，强制补一次刷新，
    // 避免 30 分钟节流把当日收盘分析拖到 15:30 之后。
    const closeDay = closedTradingDay(now())
    const closeSettledAt = closeDay ? Date.parse(`${closeDay}T15:10:00+08:00`) : NaN
    const closeWindowAt = closeDay ? Date.parse(`${closeDay}T15:15:00+08:00`) : NaN
    const closeMinutes = now().getHours() * 60 + now().getMinutes()
    const cacheLastDate = state.lastDate || Object.values(state.bars).reduce(
      (latest, bars) => (bars?.length && bars[bars.length - 1].date > (latest || '') ? bars[bars.length - 1].date : latest),
      null,
    )
    const closeDataReady = closeDay !== null && cacheLastDate >= closeDay &&
      Number(state.updatedAt || 0) >= closeSettledAt
    const needsDaily = !closeDataReady || bootstrapNeeded
    const retryMs = state.refreshFailures ? Math.max(2 * 60 * 1000, backoffMs(state.refreshFailures)) : 2 * 60 * 1000
    const forceCloseRefresh = closeMinutes >= 15 * 60 + 15 && closeMinutes < 21 * 60 &&
      Number.isFinite(closeWindowAt) && now().getTime() >= closeWindowAt &&
      closeDay !== null && !closeDataReady && !bootstrapNeeded &&
      now().getTime() - (state.closeRefreshAt || 0) >= retryMs
    // 失败后退避：连续失败 1/2/3/4+ 次分别等 30m/1h/2h/4h（上限 6h）
    const waitMs = interval === Infinity ? Infinity : state.refreshFailures ? backoffMs(state.refreshFailures) : interval
    const due = Number.isFinite(waitMs) && now().getTime() - (state.refreshTriedAt || 0) >= waitMs
    if (!paused && needsDaily && (due || forceCloseRefresh) && !state.refreshing) {
      if (forceCloseRefresh) state.closeRefreshAt = now().getTime()
      state.refreshTriedAt = now().getTime()
      if (forceCloseRefresh || !state.levels.size || bootstrapNeeded) {
        // 收盘确认、首次预热、待历史补数据必须同步，确保本次 tick 拿到结果。
        try {
          await refreshDaily()
        } catch (err) {
          logger?.warn?.(`futures-radar: 同步刷新异常 ${String(err)}`)
          state.lastRefreshOk = false
          state.lastError = String(err?.message || err)
          state.lastErrorSource = 'refresh'
        } finally {
          finishRefresh()
        }
      } else {
        // 盘中后台刷新：不让一次上游抓取堵住当前的行情/提醒请求；
        // 完成后置 dirty，下一次 tick 再重建。
        state.refreshing = refreshDaily()
          .then(finishRefresh)
          .catch((err) => {
            logger?.warn?.(`futures-radar: 后台刷新异常 ${String(err)}`)
            state.lastRefreshOk = false
            state.lastError = String(err?.message || err)
            state.lastErrorSource = 'refresh'
            finishRefresh()
          })
      }
    }
    if (state.dirty || !state.levels.size) rebuild()

    let quotes = []
    let quotesOk = false
    try {
      quotes = await fetchSnapshots(codes)
      quotesOk = true
    } catch (err) {
      state.lastError = String(err?.message || err)
      state.lastErrorSource = 'quotes'
    }
    if (quotesOk && state.lastErrorSource === 'quotes') {
      state.lastError = null
      state.lastErrorSource = null
    }
    const byCode = new Map(quotes.map((q) => [q.code, q]))
    const posByCode = new Map()
    // 手动确认真实持仓参与止损/止盈和策略退出提醒。
    for (const p of state.manual) posByCode.set(p.code, { ...p, entryStop: p.stopPrice })

    // 主连/加权比价：用 前结算 / 加权前收盘 做锚点，把加权价位换算到主连
    const ratioOf = (code, day) => {
      // 收盘确认的比价必须固化在「信号日」：夜盘 tick 的前结算会跳变，
      // 同一批确认重扫时不能再用新 tick 重算历史价。
      const anchorKey = day ? `${code}|${day}` : null
      if (anchorKey && state.ratioAnchor.has(anchorKey)) return state.ratioAnchor.get(anchorKey)
      const q = byCode.get(code)
      const pc = state.prevClose.get(code)
      if (!q || !Number.isFinite(q.prevSettle) || q.prevSettle <= 0 || !Number.isFinite(pc) || pc <= 0) return 1
      const r = q.prevSettle / pc
      const valid = r > 0.8 && r < 1.25
      if (valid && anchorKey) {
        if (state.ratioAnchor.size >= 500) state.ratioAnchor.clear()
        state.ratioAnchor.set(anchorKey, r)
      }
      return valid ? r : 1
    }

    // 已收盘锚点：15:15–21:00 用当前前结算抓一次，夜盘实时触发/持仓沿用，
    // 避免 21:00 前结算字段跳变把历史价位整体平移；白天恢复当前比价。
    const settledDay = closedTradingDay(now())
    const localMinutes = now().getHours() * 60 + now().getMinutes()
    if (localMinutes >= 15 * 60 + 15 && localMinutes < 21 * 60) {
      for (const code of codes) ratioOf(code, settledDay)
    }
    const night = localMinutes >= 21 * 60 || localMinutes < 3 * 60
    const liveRatioOf = (code) => {
      if (!night) return ratioOf(code)
      const key = `${code}|${settledDay}`
      const anchor = state.ratioAnchor.get(key)
      if (!Number.isFinite(anchor)) return ratioOf(code)
      const current = ratioOf(code)
      if (Math.abs(current / anchor - 1) > 0.01 && !state.ratioJumpLogged.has(key)) {
        state.ratioJumpLogged.add(key)
        try {
          journal?.write?.({
            at: now().getTime(), type: 'trend', kind: 'ratio_jump', code, day: settledDay,
            ratio: current, anchor, text: `夜盘比价 ${current.toFixed(4)} vs 已收盘锚点 ${anchor.toFixed(4)}`,
          })
        } catch { /* 日志失败不影响提醒 */ }
      }
      return anchor
    }

    const alerts = []
    const at = now().getTime()
    state.lastTickAt = at
    persistRuntime()
    // 跨交易日时清掉上一天的待定标记（以「已收盘交易日」为准）
    const target = closedTradingDay(now())
    if (state.confirmPending && state.confirmPendingDay !== target) {
      state.confirmPending = false
      state.confirmPendingDay = null
    }
    // 补做最近一个已收盘交易日的确认；已确认过更晚的交易日就不回退
    const skippedSignal = (code, day) => (state.skipped || []).includes(`${code}|${day}`)
    if (target && (!state.confirmDay || target > state.confirmDay)) {
      const settledAt = Date.parse(`${target}T15:10:00+08:00`)
      const withBars = codes.filter((c) => {
        if (!refreshable(c)) return false
        const b = state.bars[varietyOf(c)]
        return b && b.length >= TREND_DEFAULTS.warmup
      })
      const settledCount = withBars.filter((c) => {
        const b = state.bars[varietyOf(c)]
        // 盘中缓存里已经有今天的未收盘 bar，不能要求「最后一根必须是目标日」；
        // 只要目标日那根在序列里，就说明目标日已经抓到了。
        return b.some((row) => row.date === target)
      }).length
      const barSettled = state.lastDate !== null && state.lastDate >= target &&
        Number(state.updatedAt || 0) >= settledAt &&
        withBars.length > 0 && settledCount >= Math.ceil(withBars.length * 0.9)
      if (!barSettled) {
        state.confirmPending = true
        state.confirmPendingDay = target
        state.confirmWindow = null // 数据未定稿，别沿用上一次的窗口文案
      } else {
        state.confirmPending = false
        state.confirmPendingDay = null
        state.confirmWindow = entryWindowText(target, now())
        confirmSweep(target, ratioOf)
        state.confirmedAt = at
        for (const c of state.confirmed) {
          if (skippedSignal(c.code, target)) continue
          const tail = c.accepted ? '，已过组合约束' : `，不开仓（${c.reject}）`
          const a = {
            id: `${c.code}-confirm-${target}`, kind: 'confirm', code: c.code, name: c.name,
            dir: c.dir > 0 ? 'up' : 'down', price: c.closeMain ?? c.close, at, day: target, level: c.accepted ? 'strong' : 'normal',
            text: `收盘确认：${c.channel === 'rebound' ? '辅2 暴跌反弹' : c.dir > 0 ? '突破 55 日高点' : '跌破 55 日低点'}${tail}；入场：${state.confirmWindow}`,
          }
          const key = `${c.code}|confirm|${target}`
          const sentBefore = state.confirmSent.has(key)
          if (!sentBefore) state.confirmSent.add(key)
          if (!sentBefore && !state.seen.has(key)) {
            state.seen.add(key)
            alerts.push(a)
            try {
              journal?.write?.({
                at, type: 'trend', kind: 'confirm', code: c.code, name: c.name, dir: a.dir,
                price: c.closeMain ?? c.close, level: a.level, text: a.text, day: target,
                dataDate: target, dataAt: state.updatedAt, close: c.close, ratio: c.ratio,
                channel: c.channel, strategy: c.strategy, accepted: c.accepted, reject: c.reject || null,
              })
            } catch { /* 日志失败不影响提醒 */ }
          }
        }
      }
    }
    // 手动真实仓的策略退出（MA/TRIX/持有到期）只看已定稿日线，
    // 不依赖盘中报价的新鲜度；收盘后报价冻结也必须能出提醒。
    const exitDay = closedTradingDay(now())
    if (state.lastDate === exitDay) {
      for (const p of state.manual || []) {
        if (skippedSignal(p.code, exitDay)) continue
        const bars = state.bars[varietyOf(p.code)]
        if (!Array.isArray(bars) || !bars.length) continue
        const cfg = STRATEGIES[p.strategy]?.seriesCfg(activeCfg) || activeCfg
        const series = computeSeries(bars, cfg)
        const row = series[series.length - 1]
        const why = closeExit(row, p, cfg)
        const entryIndex = series.findIndex((b) => b.date === p.entryDate)
        const expired = entryIndex >= 0 && series.length - 1 - entryIndex >= cfg.holdDays
        if (!why && !expired) continue
        const key = `${p.code}|exit|${exitDay}`
        if (state.seen.has(key) || state.exitSent.has(key)) continue
        state.seen.add(key)
        state.exitSent.add(key)
        if (state.exitSent.size > 500) state.exitSent.delete(state.exitSent.values().next().value)
        const reason = why === 'ma' ? '跌破出场均线' : why === 'trix' ? 'TRIX 反向交叉' : '持有到期'
        const a = {
          id: `${p.code}-exit-${exitDay}`, kind: 'exit', code: p.code, name: p.name,
          dir: p.dir > 0 ? 'down' : 'up', price: row.c, at, day: exitDay, level: 'major',
          text: `${reason}（手动持仓 ${p.dir > 0 ? '多' : '空'}，收盘 ${Number(row.c).toFixed(2)}）`,
        }
        alerts.push(a)
        try {
          journal?.write?.({
            at, type: 'trend', kind: 'exit', code: a.code, name: a.name,
            dir: a.dir, price: a.price, level: a.level, text: a.text, day: exitDay,
          })
        } catch { /* 日志失败不影响提醒 */ }
      }
    }
    for (const code of codes) {
      const lv = state.levels.get(code)
      if (!lv) continue
      const q = byCode.get(code)
      if (!q || !Number.isFinite(q.last) || q.last <= 0) continue
      // 休市/午休时快照价是冻结的：超过 10 分钟没更新就不评估，避免用旧价误报
      if (!Number.isFinite(q.quoteAt) || at - q.quoteAt > 10 * 60 * 1000) continue
        const pos = posByCode.get(code)
        // 价位统一到主连：加权触发位 × 比价，持仓价同比例缩放
        const r = liveRatioOf(code)
        const lvMain = r === 1 ? lv : { ...lv, triggerUp: lv.triggerUp * r, triggerDown: lv.triggerDown * r }
        const posMain = pos
          ? {
              dir: pos.dir,
              // 手动仓录入的就是主连真实价格，不能再乘一次加权/主连比价；
              // 只有 trigger 位来自加权指数，才需要换算到主连空间。
              entryPrice: pos.entryPrice,
              stopPrice: pos.stopPrice,
              initialStop: pos.entryStop,
            }
          : null
        const out = evaluateOne({
          code, name: lv.name, levels: lvMain, price: q.last,
          position: posMain,
          seen: state.seen, day, at, monitor: MONITOR_DEFAULTS,
        }).filter((a) => !skippedSignal(code, a.day))
      for (const a of out) {
        alerts.push(a)
        try {
          journal?.write?.({
            at: a.at, type: 'trend', kind: a.kind, code: a.code, name: a.name,
            dir: a.dir, price: a.price, level: a.level, text: a.text,
            triggerPrice: a.triggerPrice ?? null, stopPrice: a.stopPrice ?? null, tpPrice: a.tpPrice ?? null,
            day: a.day,
          })
        } catch { /* 日志失败不影响提醒 */ }
      }
    }
    // 0 手信号：只提醒，不进入持仓
    for (const z of state.zeroLots || []) {
      if (skippedSignal(z.code, z.entryDate)) continue
      const key = `${z.code}|${z.entryDate}`
      if (state.zeroAlerted.has(key)) continue
      state.zeroAlerted.add(key)
      const a = {
        id: `${z.code}-zero-${z.entryDate}`, kind: 'zero-lot', code: z.code, name: z.name,
        dir: z.dir > 0 ? 'up' : 'down', price: z.entryPrice, at, day: today(), level: 'normal',
        text: `0 手信号：${z.channel === 'rebound' ? '辅2 暴跌反弹' : z.dir > 0 ? '突破 55 日高点' : '跌破 55 日低点'} ${z.entryDate}，${z.reason}，未开仓${z.backfilled ? '（补算）' : ''}`,
      }
      alerts.push(a)
      try {
        journal?.write?.({ at, type: 'trend', kind: 'zero-lot', code: z.code, name: z.name, dir: a.dir, price: z.entryPrice, level: 'normal', text: a.text, day: a.day, entryDate: z.entryDate })
      } catch { /* 日志失败不影响提醒 */ }
    }
    state.lastAlerts = alerts
    for (const a of alerts) {
      state.recent.push({ at: a.at, kind: a.kind, code: a.code, name: a.name, dir: a.dir, price: a.price, text: a.text, day: a.day })
      if (a.kind === 'trigger') addTriggered(a.day, a.code)
    }
    if (state.recent.length > 50) state.recent = state.recent.slice(-50)
    const skipDay = state.confirmDay || state.lastDate
    const skippedToday = new Set(
      (state.skipped || [])
        .filter((key) => key.endsWith(`|${skipDay}`))
        .map((key) => key.split('|')[0]),
    )
    const manualToday = new Set((state.manual || []).map((p) => p.code))
    const rejectedOpenCodes = new Set(
      (state.confirmed || []).filter((c) => c.accepted === false).map((c) => c.code),
    )
    const expectedDay = closedTradingDay(now())
    const dataStale = !!(expectedDay && state.lastDate && state.lastDate < expectedDay)
    const settlementMinutes = now().getHours() * 60 + now().getMinutes()
    const closeWindowOpen = settlementMinutes >= 15 * 60 + 15
    const settlementDone = closeWindowOpen && state.confirmDay === expectedDay && !state.confirmPending
    const settlementStatus = !closeWindowOpen
      ? 'not-yet'
      : settlementDone
        ? 'done'
        : state.confirmPending
          ? 'pending-data'
          : 'pending-confirm'
    const settlement = {
      targetDay: expectedDay,
      confirmedDay: state.confirmDay || null,
      confirmedAt: state.confirmedAt || null,
      done: settlementDone,
      pending: !settlementDone && closeWindowOpen,
      status: settlementStatus,
      nextRefreshAt: nextRefreshAt(),
    }
    persistRuntime()
    return {
      ok: true,
      op: 'trend',
      at,
      date: state.lastDate,
      dataSource: state.dataSource,
      dataStale,
      calendar: calendarStatus(now()),
      settlement,
      nextRefreshAt: settlement.nextRefreshAt,
      since: state.startDate,
      strategies: state.strategies,
      strategyCatalog: Object.values(STRATEGIES).map((s) => ({ key: s.key, label: s.label, channel: s.channel })),
      state: !state.lastDate ? 'warming' : (state.confirmPending || dataStale) ? 'stale' : !isMarketOpen() ? 'closed' : alerts.length ? 'running' : 'idle',
      open: isMarketOpen(),
      alerts,
      positions: state.manual.map((p) => {
        const distPct = Math.abs(p.entryPrice - p.stopPrice) / p.entryPrice * 100
        const weightPct = distPct > 0 ? Math.min((activeCfg.riskPct / distPct) * 100, activeCfg.maxWeightPct) : 0
        return {
          ...p, manual: true, channel: 'manual',
          entryMain: p.entryPrice, stopMain: p.stopPrice, weightPct,
          backfilled: false, stopBreached: false,
        }
      }),
      closedManual: (state.manualClosed || []).slice(-20).map((p) => ({
        id: p.id, code: p.code, name: p.name, dir: p.dir, entryDate: p.entryDate,
        entryPrice: p.entryPrice, exitDate: p.exitDate, exitPrice: p.exitPrice,
        lots: p.lots, pnlPct: p.pnlPct,
      })),
      skipped: (state.skipped || []).slice(-200),
      skippedToday: (state.skipped || [])
        .filter((key) => key.endsWith(`|${skipDay}`))
        .map((key) => {
          const code = key.split('|')[0]
          return {
            code,
            name: state.names?.get?.(code) || catalogByCode?.get?.(code)?.label || catalogByCode?.get?.(code)?.name || code,
          }
        }),
      zeroLots: (state.zeroLots || []).filter((p) => !skippedToday.has(p.code) && !manualToday.has(p.code)).map((p) => ({
        code: p.code, name: p.name, sector: p.sector, dir: p.dir, channel: p.channel, strategy: p.strategy,
        entryDate: p.entryDate, entryPrice: p.entryPrice ?? p.entryRef, stopPrice: p.stopPrice ?? p.stop,
        entryRef: p.entryRef ?? p.entryPrice, stop: p.stop ?? p.stopPrice,
        weightPct: p.weightPct, lots: 0, reason: p.reason, backfilled: !!p.backfilled,
      })),
      illiquid: state.illiquid || 0,
      tasks: (state.tasks || []).filter((t) => {
        if (t.action !== 'open' && t.action !== 'reverse') return true
        if (rejectedOpenCodes.has(t.code)) return false
        return !skippedToday.has(t.code) && !manualToday.has(t.code)
      }),
      confirmed: (state.confirmed || []).filter((c) => !skippedToday.has(c.code) && !manualToday.has(c.code)),
      unconfirmed: state.unconfirmed,
      confirmDay: state.confirmDay,
      confirmWindow: state.confirmWindow || null,
      confirmPending: !!state.confirmPending,
      equity,
      profile: state.profile,
      profileLabel: (SIZING_PROFILES[state.profile] || SIZING_PROFILES.C1).label,
      profiles: RUNTIME_PROFILE_KEYS.map((key) => SIZING_PROFILES[key]).filter(Boolean).map((p) => ({
        key: p.key, label: p.label, riskPct: p.riskPct, maxWeightPct: p.maxWeightPct,
        maxPositions: p.maxPositions, maxSector: p.maxSector,
        maxNotionalPct: p.maxNotionalPct, maxMarginPct: p.maxMarginPct, maxRiskPct: p.maxRiskPct,
      })),
      capRejected: (state.capRejected || []).map((p) => ({
        code: p.code, name: p.name, dir: p.dir, entryDate: p.entryDate, lots: p.lots,
        entryPrice: p.entryPrice, reason: p.reject || p.capReason,
      })),
      refreshFailures: state.refreshFailures || 0,
      refreshPausedUntil: state.pausedUntil || null,
      refreshErrors: (state.refreshErrors || []).slice(-20),
      pendingHistory: (state.pendingHistory || []).slice(-20),
      lastErrorSource: state.lastErrorSource || '',
      lastRefreshSuccessAt: state.lastRefreshSuccessAt || 0,
      recent: state.recent.slice(-20),
      error: state.lastError,
    }
  }

  /** 用户选择“不买入”：只记录跳过，不进入持仓，也不影响策略回放 */
  function manualSkip(input = {}) {
    const code = String(input.code || '').toUpperCase()
    const day = String(input.day || today())
    if (!code) return { ok: false, error: '品种无效' }
    const key = `${code}|${day}`
    if (!state.skipped.includes(key)) state.skipped.push(key)
    state.skipped = state.skipped.slice(-200)
    // 拒绝后这次任务不再占并发/资金名额；立即重建，下一次查询就能看到其他合约补位。
    state.dirty = true
    saveManual()
    try { rebuild() } catch (err) { logger?.warn?.(`futures-radar: 跳过信号后重建失败 ${String(err)}`) }
    return { ok: true, skipped: key }
  }

  /** 用户手动确认一笔真实持仓：只有这里写入的仓位才会进入「当前持仓」 */
  function manualOpen(input = {}) {
    const code = String(input.code || '').toUpperCase()
    const dir = Number(input.dir)
    const entryPrice = Number(input.entryPrice)
    const stopPrice = Number(input.stop)
    const lots = Math.floor(Number(input.lots))
    if (!code || ![1, -1].includes(dir)) return { ok: false, error: '品种或方向无效' }
    if (!(entryPrice > 0) || !(stopPrice > 0)) return { ok: false, error: '买入价/止损价无效' }
    if ((dir > 0 && stopPrice >= entryPrice) || (dir < 0 && stopPrice <= entryPrice)) return { ok: false, error: '止损方向错误' }
    if (!(lots > 0)) return { ok: false, error: '手数必须大于 0' }
    if (state.manual.some((p) => p.code === code)) return { ok: false, error: `${code} 已有手动持仓` }
    const mult = multipliers.contracts[varietyOf(code)]
    if (!mult) return { ok: false, error: '缺少合约乘数' }
    if (Number.isFinite(Number(input.equity)) && Number(input.equity) >= 0) equity = Number(input.equity)
    if (RUNTIME_PROFILE_KEYS.includes(input.profile)) activeCfg = { ...TREND_DEFAULTS, ...SIZING_PROFILES[input.profile] }
    if (!(equity > 0)) return { ok: false, error: '请先在配置里设置账户权益' }
    // 手动仓的止损是风险边界，不能用策略侧的 1%–8% 钳制去静默改写。
    // 用户可改买入价，因此止损距离可能被改出区间；两端都拒绝，避免放宽后实亏放大。
    const minStopPct = Number.isFinite(activeCfg.minStopPct) ? activeCfg.minStopPct : 1
    const maxStopPct = Number.isFinite(activeCfg.maxStopPct) ? activeCfg.maxStopPct : 8
    const distPct = Math.abs(stopPrice - entryPrice) / entryPrice * 100
    if (distPct < minStopPct - 0.01) {
      return { ok: false, error: `止损过近（${distPct.toFixed(2)}% < ${minStopPct}%），跳空与滑点会让实际亏损远超风险预算，请调整买入价或止损` }
    }
    if (distPct > maxStopPct + 0.01) {
      return { ok: false, error: `止损过远（${distPct.toFixed(2)}% > ${maxStopPct}%），单手风险超出方案区间，请调整买入价或止损` }
    }
    const sector = sectorOf ? sectorOf(code) : '其他'
    const candidate = {
      code, sector, dir, lots,
      entryRef: entryPrice, stop: stopPrice, multiplier: mult,
    }
    const base = (state.manual || []).map((p) => ({
      code: p.code, sector: p.sector || (sectorOf ? sectorOf(p.code) : '其他'), dir: p.dir,
      lots: Number(p.lots) || 0, entryRef: p.entryPrice, stop: p.stopPrice,
      multiplier: Number(p.multiplier) || multipliers.contracts[varietyOf(p.code)] || 0,
    }))
    // 以用户实际录入的买入价、止损和手数重跑组合/名义/保证金/风险准入，
    // 不能只信前端显示的“已过约束”。
    const admitted = admitExposure([candidate], base, activeCfg, equity)
    if (!admitted.accepted.includes(candidate)) {
      return { ok: false, error: admitted.rejected[0]?.reject || '超出组合/资金上限' }
    }
    const name = input.name || catalogByCode?.get?.(code)?.label || catalogByCode?.get?.(code)?.name || code
    const position = {
      id: `${code}-${now().getTime()}`,
      code, name, dir, entryDate: today(), entryPrice, stopPrice, lots, multiplier: mult,
      channel: 'manual', manual: true, sector,
      strategy: STRATEGIES[input.strategy] ? input.strategy : 'breakout',
      entryMain: entryPrice, stopMain: stopPrice, createdAt: now().getTime(),
    }
    state.manual.push(position)
    state.dirty = true
    saveManual()
    try { rebuild() } catch (err) { logger?.warn?.(`futures-radar: 确认持仓后重建失败 ${String(err)}`) }
    return { ok: true, position }
  }

  /** 手动平仓：记录真实出场价，写入 closed 供回顾 */
  function manualClose(input = {}) {
    const id = String(input.id || '')
    const exitPrice = Number(input.exitPrice)
    const idx = state.manual.findIndex((p) => p.id === id)
    if (idx < 0) return { ok: false, error: '找不到该手动持仓' }
    if (!(exitPrice > 0)) return { ok: false, error: '平仓价无效' }
    const [p] = state.manual.splice(idx, 1)
    const pnlPct = ((exitPrice / p.entryPrice) - 1) * 100 * p.dir
    const closed = { ...p, exitDate: today(), exitPrice, pnlPct, closedAt: now().getTime() }
    state.manualClosed.push(closed)
    state.manualClosed = state.manualClosed.slice(-100)
    state.dirty = true
    saveManual()
    try { rebuild() } catch (err) { logger?.warn?.(`futures-radar: 平仓后重建失败 ${String(err)}`) }
    return { ok: true, closed }
  }

  /** 清空策略回放的自动持仓：把监控起点重置到今天，旧仓视为历史，不碰手动真实持仓。 */
  function resetStart(day = today()) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(day)) ? String(day) : today()
    state.startDate = date
    state.dirty = true
    try {
      fs.mkdirSync(path.dirname(startPath), { recursive: true })
      fs.writeFileSync(startPath, JSON.stringify({
        date,
        note: `用户重置：清空 ${date} 及之前入场的策略持仓，只分析 ${date} 之后的信号`,
      }, null, 2))
    } catch (err) {
      return { ok: false, error: `写入监控起点失败：${String(err?.message || err)}` }
    }
    return { ok: true, startDate: date }
  }

  load()
  seedSeen()
  seedRecent()
  /** 最近 N 根 bar 的来源分布，供 health/对账用；不参与信号。 */
  function barSourceSummary(limit = 5) {
    const out = {}
    for (const [v, bars] of Object.entries(state.bars || {})) {
      if (!Array.isArray(bars) || !bars.length) continue
      const counts = { kline: 0, snapshot: 0, quote: 0, unknown: 0 }
      for (const bar of bars.slice(-limit)) {
        const source = bar?.source || 'unknown'
        counts[source] = (counts[source] || 0) + 1
      }
      out[v] = counts
    }
    return out
  }

  return { tick, state, file, refreshDaily, rebuild, manualOpen, manualClose, manualSkip, resetStart, barSourceSummary, calendarStatus }
}
