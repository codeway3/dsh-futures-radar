#!/usr/bin/env node
/**
 * ATR 波动率均值回归近似回测。
 *
 * 信号：Z = (Close - MA20) / ATR20
 *   做空：Z > threshold 且当根阴线，止损当日高点；
 *   做多：Z < -threshold 且当根阳线，止损当日低点。
 * 出场：收盘回到 MA10，或持有 N 天；止损盘中触发。
 *
 * 数据：tmp/cache-main-10y.json（主连日线；避免加权指数不可成交）。
 * 口径：信号日收盘定信号，次日开盘入场；0.1%/边成本；
 *       未模拟换月、涨跌停、滑点与保证金追缴。
 *
 * 用法：
 *   node scripts/backtest-atr-reversion.mjs [--equity=500000] [--profile=C3]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sectorOf } from '../sectors.js'
import {
  TREND_DEFAULTS, SIZING_PROFILES, computeSeries, positionLots,
} from '../trend.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = path.join(ROOT, 'tmp', 'cache-main-10y.json')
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

const varietyOf = (code) => String(code).replace(/\d+$/, '')

function load() {
  const cache = JSON.parse(fs.readFileSync(CACHE, 'utf8'))
  const mult = JSON.parse(fs.readFileSync(MULT, 'utf8')).contracts
  const catalog = JSON.parse(fs.readFileSync(TRACKED, 'utf8'))
  const nameOf = new Map(catalog.map((c) => [varietyOf(c.code), c.label || c.name || c.code]))
  return { bars: cache, mult, nameOf }
}

/**
 * 单品种事件回放。返回 trades 列表，trade 的 entry/exit 都已落地。
 */
function collectTrades(bars, mult, nameOf, cfg, { zThreshold = 3, holdDays = 5 } = {}) {
  const trades = []
  for (const [v, rows] of Object.entries(bars)) {
    const upper = v.toUpperCase()
    if (CFFEX.has(upper) || !mult[upper]) continue
    if (!Array.isArray(rows) || rows.length < 80) continue
    const sector = sectorOf(`${upper}0`) || '其他'
    const name = nameOf.get(upper) || upper
    const series = computeSeries(rows, { ...TREND_DEFAULTS, ...cfg })
    let pos = null
    for (let i = 60; i < series.length; i++) {
      const row = series[i]
      if (pos) {
        // 盘中止损优先：用当日最高/最低判断
        const hit = pos.dir > 0 ? row.l <= pos.stop : row.h >= pos.stop
        if (hit) {
          const exitPrice = pos.dir > 0 ? Math.min(row.o, pos.stop) : Math.max(row.o, pos.stop)
          const pnlPct = ((exitPrice / pos.entryPrice) - 1) * 100 * pos.dir
          trades.push({ ...pos, exitDate: row.date, exitPrice, exitReason: 'stop', pnlPct, sector, name, multiplier: mult[upper] })
          pos = null
          continue
        }
        const hold = i - pos.entryIndex
        const backToMa = pos.dir > 0 ? row.c >= row.ma10 : row.c <= row.ma10
        const expired = hold >= holdDays
        if ((backToMa || expired) && i < series.length - 1) {
          const next = series[i + 1]
          const exitPrice = next.o
          const pnlPct = ((exitPrice / pos.entryPrice) - 1) * 100 * pos.dir
          trades.push({ ...pos, exitDate: next.date, exitPrice, exitReason: backToMa ? 'ma10' : 'hold', pnlPct, sector, name, multiplier: mult[upper] })
          pos = null
        }
        continue
      }
      if (i + 1 >= series.length) continue
      const atr = row.atrPct / 100 * row.c
      if (!(atr > 0) || !Number.isFinite(row.ma20) || !Number.isFinite(row.ma10)) continue
      const z = (row.c - row.ma20) / atr
      const bearish = row.c < row.o
      const bullish = row.c > row.o
      let dir = 0
      let stop = NaN
      if (z > zThreshold && bearish) { dir = -1; stop = row.h }
      else if (z < -zThreshold && bullish) { dir = 1; stop = row.l }
      if (!dir) continue
      const next = series[i + 1]
      if (!(next.o > 0)) continue
      // 跳空穿过止损：这笔交易不成立，避免负止损距离
      if (dir > 0 ? next.o <= stop : next.o >= stop) continue
      pos = {
        code: `${upper}0`, var: upper, dir,
        signalDate: row.date, signalIndex: i,
        entryIndex: i + 1, entryDate: next.date, entryPrice: next.o,
        stopPrice: stop, channel: 'atr-reversion',
      }
    }
    if (pos) {
      const last = series[series.length - 1]
      const pnlPct = ((last.c / pos.entryPrice) - 1) * 100 * pos.dir
      trades.push({ ...pos, exitDate: last.date, exitPrice: last.c, exitReason: 'eod', pnlPct, sector, name, multiplier: mult[upper] })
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
      open.splice(i, 1)
    }
  }
  for (const t of trades) {
    closeUpTo(t.entryDate)
    if (open.length >= cfg.maxPositions) continue
    if (open.filter((p) => p.sector === t.sector).length >= cfg.maxSector) continue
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
    open.push({ ...t, lots, notional, margin, risk, pnl: null })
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
  const yearly = new Map()
  for (const t of accepted) {
    const y = t.entryDate.slice(0, 4)
    yearly.set(y, (yearly.get(y) || 0) + t.pnl)
  }
  return {
    finalEquity,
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
    yearly: Object.fromEntries([...yearly.entries()].map(([y, p]) => [y, p / startEquity * 100])),
  }
}

const { bars, mult, nameOf } = load()
const profile = SIZING_PROFILES[PROFILE] || SIZING_PROFILES.C3
const cfg = { ...TREND_DEFAULTS, ...profile }
const variants = [
  { label: 'Z3.0 / 5日', z: 3.0, hold: 5 },
  { label: 'Z3.0 / 10日', z: 3.0, hold: 10 },
  { label: 'Z2.5 / 5日', z: 2.5, hold: 5 },
  { label: 'Z3.5 / 5日', z: 3.5, hold: 5 },
  { label: 'Z3.0 / 3日', z: 3.0, hold: 3 },
]
console.log(`\n  ATR 均值回归回测 · ${PROFILE} · 初始权益 ${START.toLocaleString()} · 主连日线\n`)
for (const v of variants) {
  const trades = collectTrades(bars, mult, nameOf, cfg, { zThreshold: v.z, holdDays: v.hold })
  const r = simulate(trades, cfg, START)
  const y2017 = r.yearly['2017']
  const y2022 = r.yearly['2022']
  console.log(`  ${v.label.padEnd(14)} 交易 ${String(r.trades).padStart(4)} · 胜率 ${r.winRatePct.toFixed(1)}% · PF ${r.profitFactor ? r.profitFactor.toFixed(2) : '—'} · 年化 ${r.annualizedPct >= 0 ? '+' : ''}${r.annualizedPct.toFixed(1)}% · DD ${r.maxDrawdownPct.toFixed(1)}% · 2017 ${Number.isFinite(y2017) ? (y2017 >= 0 ? '+' : '') + y2017.toFixed(1) + '%' : '—'} · 2022 ${Number.isFinite(y2022) ? (y2022 >= 0 ? '+' : '') + y2022.toFixed(1) + '%' : '—'}`)
}
