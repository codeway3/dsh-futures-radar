#!/usr/bin/env node
/**
 * 定仓方案近似回测（C1/C2/C3）。
 *
 * 数据：tmp/cache-weighted-10y.json（加权指数，2015-01 → 2026-11）
 * 口径：主策略 + 辅2；次日开盘入场；盘中止损；0.1%/边成本；
 *       并发 8 / 板块 2；按当日已实现权益定仓，并施加组合名义/保证金/风险上限。
 *
 * 这是“同信号、不同定仓”的对照，不是逐日盯市级精确回测：
 * 未模拟盘中资金占用、滑点、合约换月和保证金追缴。
 *
 * 用法：node scripts/backtest-profiles.mjs [--equity=500000] [--profile=C3]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sectorOf } from '../sectors.js'
import {
  TREND_DEFAULTS, REBOUND_CONFIG, SIZING_PROFILES,
  computeSeries, replaySeries, breakoutSignal, reboundSignal, positionLots,
} from '../trend.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = path.join(ROOT, 'tmp', 'cache-weighted-10y.json')
const MULT = path.join(ROOT, 'data', 'multipliers.json')
const TRACKED = path.join(ROOT, 'data', 'catalog.json')
const CFFEX = new Set(['IC', 'IF', 'IH', 'IM', 'T', 'TF', 'TS', 'TL'])
const COST_RATE = 0.001 // 单边
const START = (() => {
  const arg = process.argv.find((a) => a.startsWith('--equity='))
  return arg ? Number(arg.slice(9)) : 500_000
})()
const ONLY = (() => {
  const arg = process.argv.find((a) => a.startsWith('--profile='))
  return arg ? arg.slice(10).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : null
})()
const OVERRIDES = (() => {
  const map = {
    '--risk=': 'riskPct', '--max-weight=': 'maxWeightPct',
    '--max-positions=': 'maxPositions', '--max-sector=': 'maxSector',
    '--max-notional=': 'maxNotionalPct', '--max-margin=': 'maxMarginPct', '--max-risk=': 'maxRiskPct',
  }
  const out = {}
  for (const arg of process.argv) {
    for (const [prefix, key] of Object.entries(map)) {
      if (arg.startsWith(prefix)) out[key] = Number(arg.slice(prefix.length))
    }
  }
  return out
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

function collectTrades(bars, mult, nameOf, cfg) {
  const trades = []
  for (const [v, raw] of Object.entries(bars)) {
    const upper = v.toUpperCase()
    if (CFFEX.has(upper) || !mult[upper]) continue
    if (!Array.isArray(raw) || raw.length < cfg.warmup + 30) continue
    const sector = sectorOf(`${upper}0`) || '其他'
    const name = nameOf.get(upper) || upper
    const series = computeSeries(raw, cfg)
    const main = replaySeries(series, { cfg, signalFn: (s, i) => breakoutSignal(s[i], cfg), sector })
    const add = (t, channel) => {
      const exitPrice = t.exitPrice
      const entryPrice = t.entryPrice
      const stopPrice = t.stopPrice
      if (![entryPrice, exitPrice, stopPrice].every(Number.isFinite)) return
      const pnlPct = ((exitPrice / entryPrice) - 1) * 100 * t.dir
      trades.push({
        code: `${upper}0`, var: upper, name, sector, channel,
        dir: t.dir, entryDate: t.entryDate, exitDate: t.exitDate,
        entryPrice, exitPrice, stopPrice, pnlPct,
        multiplier: mult[upper],
      })
    }
    for (const t of main.trades) add(t, 'main')
    if (main.pos) {
      const last = series[series.length - 1]
      add({ ...main.pos, exitDate: last.date, exitPrice: last.c }, 'main')
    }
    const seriesR = computeSeries(raw, REBOUND_CONFIG)
    const rb = replaySeries(seriesR, { cfg: REBOUND_CONFIG, signalFn: (s, i) => reboundSignal(s[i], REBOUND_CONFIG), sector })
    for (const t of rb.trades) add(t, 'rebound')
    if (rb.pos) {
      const last = seriesR[seriesR.length - 1]
      add({ ...rb.pos, exitDate: last.date, exitPrice: last.c }, 'rebound')
    }
  }
  return trades.sort((a, b) => (a.entryDate < b.entryDate ? -1 : a.entryDate > b.entryDate ? 1 : 0))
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
    const pos = { ...t, lots, notional, margin, risk, pnl: null, realized: false }
    open.push(pos)
    accepted.push(pos)
  }
  closeUpTo('9999-12-31')

  // 逐日盯市曲线：用每个品种自己的收盘价；找不到当天价格则沿用上一个点。
  const lastClose = new Map()
  const dates = new Set()
  for (const t of accepted) dates.add(t.entryDate)
  for (const t of trades) dates.add(t.exitDate)
  const dayList = [...dates].filter(Boolean).sort()
  let peak = startEquity
  let maxDD = 0
  const curve = []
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
      const p = pending[cursor]
      realizedCash += p.pnl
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
    curve.push(marked)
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
      const ev = accepted.flatMap((t) => [{ d: t.entryDate, x: 1 }, { d: t.exitDate, x: -1 }]).sort((a, b) => (a.d === b.d ? a.x : a.d < b.d ? -1 : 1))
      for (const e of ev) { cur += e.x; n = Math.max(n, cur) }
      return n
    })(),
    years,
  }
}

const { bars, mult, nameOf } = load()
const profiles = ONLY ?? ['C1', 'C2', 'C3']
console.log(`\n  定仓方案回测 · 初始权益 ${START.toLocaleString()} · 加权指数 2015-01 → 2026-11\n`)
for (const key of profiles) {
  const profile = SIZING_PROFILES[key]
  if (!profile) { console.log(`  未知方案 ${key}`); continue }
  const cfg = { ...TREND_DEFAULTS, ...profile, ...OVERRIDES }
  const trades = collectTrades(bars, mult, nameOf, cfg)
  const r = simulate(trades, cfg, START)
  console.log(`  ${key} ${profile.label}`)
  console.log(`    参数 risk ${cfg.riskPct}% / weight ${cfg.maxWeightPct}% / pos ${cfg.maxPositions} / sector ${cfg.maxSector} / notional ${cfg.maxNotionalPct}% / margin ${cfg.maxMarginPct}% / risk-cap ${cfg.maxRiskPct}%`)
  console.log(`    交易 ${r.trades} 笔 · 胜率 ${r.winRatePct.toFixed(1)}% · PF ${r.profitFactor ? r.profitFactor.toFixed(2) : '—'} · 平均 ${r.avgPnlPct >= 0 ? '+' : ''}${r.avgPnlPct.toFixed(2)}%`)
  console.log(`    期末 ${Math.round(r.finalEquity).toLocaleString()} · 总收益 ${r.returnPct >= 0 ? '+' : ''}${r.returnPct.toFixed(1)}% · 年化 ${r.annualizedPct >= 0 ? '+' : ''}${r.annualizedPct.toFixed(1)}% · 最大回撤 ${r.maxDrawdownPct.toFixed(1)}%`)
  console.log(`    平均手数 ${r.avgLots.toFixed(2)} · 最大并发 ${r.maxOpen}\n`)
}
