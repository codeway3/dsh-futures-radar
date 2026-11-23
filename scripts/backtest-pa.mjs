#!/usr/bin/env node
/**
 * PA（价格行为）过滤器的近似回测。
 *
 * 目的不是证明 Al Brooks 体系“有效”，而是回答：
 *   1. 强趋势棒过滤能否改善 55 日突破；
 *   2. 高重叠震荡过滤能否减少震荡市亏损；
 *   3. 失败突破反转是否值得单独做。
 *
 * 数据与 backtest-profiles.mjs 相同，均为近似回测：
 *   - 次日开盘入场、盘中止损；
 *   - 0.1%/边成本；
 *   - 未模拟滑点、换月、保证金追缴；
 *   - 所有变体使用同一套 C3 组合上限和定仓，只改变信号。
 *
 * 用法：
 *   node scripts/backtest-pa.mjs [--equity=500000] [--profile=C3]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sectorOf } from '../sectors.js'
import {
  TREND_DEFAULTS, SIZING_PROFILES, computeSeries, replaySeries,
  breakoutSignal, positionLots,
} from '../trend.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = path.join(ROOT, 'tmp', 'cache-weighted-10y.json')
const MULT = path.join(ROOT, 'data', 'multipliers.json')
const TRACKED = path.join(ROOT, 'data', 'catalog.json')
const CFFEX = new Set(['IC', 'IF', 'IH', 'IM', 'T', 'TF', 'TS', 'TL'])
const COST_RATE = 0.001
const START = (() => {
  const arg = process.argv.find((a) => a.startsWith('--equity='))
  return arg ? Number(arg.slice(9)) : 500_000
})()
const PROFILE = (() => {
  const arg = process.argv.find((a) => a.startsWith('--profile='))
  return arg ? arg.slice(10).toUpperCase() : 'C3'
})()
const FROM = (() => {
  const arg = process.argv.find((a) => a.startsWith('--from='))
  return arg ? arg.slice(7) : null
})()
const TO = (() => {
  const arg = process.argv.find((a) => a.startsWith('--to='))
  return arg ? arg.slice(5) : null
})()

const varietyOf = (code) => String(code).replace(/\d+$/, '')
const round = (n, d = 2) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null)

function load() {
  const cache = JSON.parse(fs.readFileSync(CACHE, 'utf8'))
  const mult = JSON.parse(fs.readFileSync(MULT, 'utf8')).contracts
  const catalog = JSON.parse(fs.readFileSync(TRACKED, 'utf8'))
  const nameOf = new Map(catalog.map((c) => [varietyOf(c.code), c.label || c.name || c.code]))
  return { bars: cache.bars, mult, nameOf }
}

function avgBody(series, i, n = 10) {
  let sum = 0
  let count = 0
  for (let j = Math.max(0, i - n); j < i; j++) {
    const r = series[j]
    if (!r) continue
    const b = Math.abs(r.c - r.o)
    if (Number.isFinite(b)) { sum += b; count++ }
  }
  return count ? sum / count : NaN
}

/** 阿布“强趋势棒”的机械化版本：实体/均实体、反向影线、收盘位置。 */
function strongBar(series, i, dir) {
  const r = series[i]
  if (!r) return false
  const body = Math.abs(r.c - r.o)
  const range = r.h - r.l
  if (!(body > 0) || !(range > 0)) return false
  const base = avgBody(series, i, 10)
  if (!Number.isFinite(base) || body < 1.5 * base) return false
  const shadow = dir > 0 ? r.h - Math.max(r.o, r.c) : Math.min(r.o, r.c) - r.l
  if (shadow > 0.2 * body) return false
  const closePos = dir > 0 ? (r.c - r.l) / range : (r.h - r.c) / range
  return closePos >= 0.6
}

function overlapRatio(a, b) {
  if (!a || !b) return 0
  const inter = Math.min(a.h, b.h) - Math.max(a.l, b.l)
  const minRange = Math.min(a.h - a.l, b.h - b.l)
  return minRange > 0 ? Math.max(0, inter) / minRange : 0
}

/** 两根连续 K 线高度重叠、波动没有扩张，视为震荡环境。 */
function highOverlap(series, i) {
  if (i < 1) return false
  const a = series[i - 1]
  const b = series[i]
  if (!a || !b) return false
  const ra = a.h - a.l
  const rb = b.h - b.l
  if (!(ra > 0) || !(rb > 0)) return false
  const ratio = overlapRatio(a, b)
  const expansion = Math.max(ra, rb) / Math.min(ra, rb)
  const closeShift = Math.abs(b.c - a.c)
  return ratio >= 0.65 && expansion <= 1.5 && closeShift <= 0.4 * Math.min(ra, rb)
}

function breakoutWithFilters(cfg, { strong = false, tr = false } = {}) {
  return (s, i) => {
    const sig = breakoutSignal(s[i], cfg)
    if (!sig) return 0
    if (tr && highOverlap(s, i)) return 0
    if (strong && !strongBar(s, i, sig)) return 0
    return sig
  }
}

/** 20 日区间失败突破：突破后 3 根内收回区间，并收出反向强棒。 */
function failedBreakout(cfg, { strong = true } = {}) {
  return (s, i) => {
    if (i < 22) return 0
    const row = s[i]
    const prior = s.slice(i - 20, i)
    const priorHigh = Math.max(...prior.map((r) => r.h))
    const priorLow = Math.min(...prior.map((r) => r.l))
    const recent = s.slice(Math.max(0, i - 3), i + 1)
    const brokeUp = recent.some((r) => r.h > priorHigh)
    const brokeDown = recent.some((r) => r.l < priorLow)
    const bearish = row.c < row.o
    const bullish = row.c > row.o
    if (brokeUp && bearish && row.c < priorHigh) {
      if (!strong || strongBar(s, i, -1)) return -1
    }
    if (brokeDown && bullish && row.c > priorLow) {
      if (!strong || strongBar(s, i, 1)) return 1
    }
    return 0
  }
}

function collectTrades(bars, mult, nameOf, cfg, signalFn) {
  const trades = []
  for (const [v, raw] of Object.entries(bars)) {
    const upper = v.toUpperCase()
    if (CFFEX.has(upper) || !mult[upper]) continue
    if (!Array.isArray(raw) || raw.length < cfg.warmup + 30) continue
    const sector = sectorOf(`${upper}0`) || '其他'
    const name = nameOf.get(upper) || upper
    const series = computeSeries(raw, cfg)
    const rep = replaySeries(series, { cfg, signalFn, sector })
    const add = (t) => {
      if (![t.entryPrice, t.exitPrice, t.stopPrice].every(Number.isFinite)) return
      const pnlPct = ((t.exitPrice / t.entryPrice) - 1) * 100 * t.dir
      trades.push({
        code: `${upper}0`, var: upper, name, sector,
        dir: t.dir, entryDate: t.entryDate, exitDate: t.exitDate,
        entryPrice: t.entryPrice, exitPrice: t.exitPrice, stopPrice: t.stopPrice,
        pnlPct, multiplier: mult[upper],
      })
    }
    for (const t of rep.trades) add(t)
    if (rep.pos) {
      const last = series[series.length - 1]
      add({ ...rep.pos, exitDate: last.date, exitPrice: last.c })
    }
  }
  return trades
    .filter((t) => (!FROM || t.entryDate >= FROM) && (!TO || t.entryDate <= TO))
    .sort((a, b) => (a.entryDate < b.entryDate ? -1 : a.entryDate > b.entryDate ? 1 : 0))
}

function simulate(trades, cfg, startEquity) {
  const accepted = []
  const open = []
  let cash = startEquity
  const maxNotional = startEquity * (cfg.maxNotionalPct / 100)
  const maxMargin = startEquity * (cfg.maxMarginPct / 100)
  const maxRisk = startEquity * (cfg.maxRiskPct / 100)

  const closeUpTo = (day) => {
    for (let i = open.length - 1; i >= 0; i--) {
      const p = open[i]
      if (p.exitDate > day) continue
      const gross = p.lots * p.multiplier * (p.exitPrice - p.entryPrice) * p.dir
      const cost = p.lots * p.multiplier * (p.entryPrice + p.exitPrice) * COST_RATE
      cash += gross - cost
      p.pnl = gross - cost
      p.realized = true
      open.splice(i, 1)
    }
  }

  for (const t of trades) {
    closeUpTo(t.entryDate)
    if (open.length >= cfg.maxPositions) continue
    if (open.some((p) => p.sector === t.sector) && open.filter((p) => p.sector === t.sector).length >= cfg.maxSector) continue
    const size = positionLots({
      entryPrice: t.entryPrice, stopPrice: t.stopPrice, equity: cash,
      riskPct: cfg.riskPct, maxWeightPct: cfg.maxWeightPct, multiplier: t.multiplier,
    })
    const lots = size?.lots ?? 0
    if (!(lots > 0)) continue
    const notional = lots * t.entryPrice * t.multiplier
    const margin = notional * ((cfg.marginRatePct || 10) / 100)
    const risk = lots * Math.abs(t.entryPrice - t.stopPrice) * t.multiplier
    const used = open.reduce((a, p) => ({
      notional: a.notional + p.lots * p.entryPrice * p.multiplier,
      margin: a.margin + p.lots * p.entryPrice * p.multiplier * ((cfg.marginRatePct || 10) / 100),
      risk: a.risk + p.lots * Math.abs(p.entryPrice - p.stopPrice) * p.multiplier,
    }), { notional: 0, margin: 0, risk: 0 })
    if (used.notional + notional > maxNotional) continue
    if (used.margin + margin > maxMargin) continue
    if (used.risk + risk > maxRisk) continue
    open.push({ ...t, lots, notional, margin, risk, pnl: null, realized: false })
    accepted.push(open[open.length - 1])
  }
  closeUpTo('9999-12-31')

  const lastClose = new Map()
  const dates = new Set()
  for (const t of accepted) dates.add(t.entryDate)
  for (const t of trades) dates.add(t.exitDate)
  const dayList = [...dates].filter(Boolean).sort()
  let peak = startEquity
  let maxDD = 0
  const byCode = new Map()
  for (const t of trades) {
    if (!byCode.has(t.var)) byCode.set(t.var, new Map())
    const m = byCode.get(t.var)
    if (!m.has(t.entryDate)) m.set(t.entryDate, t.entryPrice)
    if (!m.has(t.exitDate)) m.set(t.exitDate, t.exitPrice)
  }
  let realizedCash = startEquity
  const pending = accepted.slice().sort((a, b) => (a.exitDate < b.exitDate ? -1 : 1))
  let cursor = 0
  for (const day of dayList) {
    while (cursor < pending.length && pending[cursor].exitDate <= day) {
      realizedCash += pending[cursor].pnl
      cursor += 1
    }
    let mtm = 0
    for (const t of accepted) {
      if (t.entryDate <= day && day < t.exitDate) {
        const c = lastClose.get(t.var) ?? t.entryPrice
        mtm += t.lots * t.multiplier * (c - t.entryPrice) * t.dir
      }
      const c = byCode.get(t.var)?.get(day)
      if (c) lastClose.set(t.var, c)
    }
    const marked = realizedCash + mtm
    peak = Math.max(peak, marked)
    maxDD = Math.min(maxDD, marked / peak - 1)
  }

  const wins = accepted.filter((t) => t.pnl > 0)
  const losses = accepted.filter((t) => t.pnl <= 0)
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0)
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0))
  const finalEquity = realizedCash
  const days = dayList.length ? (Date.parse(dayList[dayList.length - 1]) - Date.parse(dayList[0])) / 86400000 : 0
  const years = Math.max(days / 365.25, 1 / 12)
  return {
    startEquity, finalEquity,
    returnPct: (finalEquity / startEquity - 1) * 100,
    annualizedPct: (Math.pow(finalEquity / startEquity, 1 / years) - 1) * 100,
    maxDrawdownPct: maxDD * 100,
    trades: accepted.length,
    winRatePct: accepted.length ? (wins.length / accepted.length) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    avgPnlPct: accepted.length ? accepted.reduce((a, t) => a + t.pnlPct, 0) / accepted.length : 0,
    avgLots: accepted.length ? accepted.reduce((a, t) => a + t.lots, 0) / accepted.length : 0,
    maxOpen: (() => {
      let n = 0; let cur = 0
      const ev = accepted.flatMap((t) => [{ d: t.entryDate, x: 1 }, { d: t.exitDate, x: -1 }])
        .sort((a, b) => (a.d === b.d ? a.x : a.d < b.d ? -1 : 1))
      for (const e of ev) { cur += e.x; n = Math.max(n, cur) }
      return n
    })(),
    years,
  }
}

const { bars, mult, nameOf } = load()
const profile = SIZING_PROFILES[PROFILE] || SIZING_PROFILES.C3
const cfg = { ...TREND_DEFAULTS, ...profile }
const variants = [
  { key: 'baseline', label: '55日突破（基线）', signal: breakoutWithFilters(cfg) },
  { key: 'strong', label: '+强趋势棒', signal: breakoutWithFilters(cfg, { strong: true }) },
  { key: 'tr', label: '+震荡过滤', signal: breakoutWithFilters(cfg, { tr: true }) },
  { key: 'strong_tr', label: '+强棒+震荡过滤', signal: breakoutWithFilters(cfg, { strong: true, tr: true }) },
  { key: 'failed', label: '失败突破反转', signal: failedBreakout(cfg, { strong: false }) },
  { key: 'failed_strong', label: '失败突破+强棒', signal: failedBreakout(cfg, { strong: true }) },
]

console.log(`\n  PA 过滤器回测 · ${PROFILE} · 初始权益 ${START.toLocaleString()} · 加权指数 2015-01 → 2026-11\n`)
for (const v of variants) {
  const trades = collectTrades(bars, mult, nameOf, cfg, v.signal)
  const r = simulate(trades, cfg, START)
  console.log(`  ${v.label}`)
  console.log(`    交易 ${r.trades} 笔 · 胜率 ${r.winRatePct.toFixed(1)}% · PF ${r.profitFactor ? r.profitFactor.toFixed(2) : '—'} · 平均 ${r.avgPnlPct >= 0 ? '+' : ''}${r.avgPnlPct.toFixed(2)}%`)
  console.log(`    期末 ${Math.round(r.finalEquity).toLocaleString()} · 总收益 ${r.returnPct >= 0 ? '+' : ''}${r.returnPct.toFixed(1)}% · 年化 ${r.annualizedPct >= 0 ? '+' : ''}${r.annualizedPct.toFixed(1)}% · 最大回撤 ${r.maxDrawdownPct.toFixed(1)}% · 最大并发 ${r.maxOpen}\n`)
}
