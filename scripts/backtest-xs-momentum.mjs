#!/usr/bin/env node
/**
 * 横截面动量（Cross-Sectional Momentum）近似回测。
 *
 * 信号：按过去 N 日收益率排序，做多最强一档、做空最弱一档；
 * 可选 MA60 趋势过滤；每周/每两周调仓；等权，多空各半。
 * 数据：tmp/cache-weighted-10y.json 的加权指数日线。
 *
 * 重要限制：
 *   - 用加权指数收益率直接模拟，不模拟合约乘数、保证金、换月和涨跌停；
 *   - 成本按换手 0.1%/边；
 *   - 每个调仓日按收盘价换仓，持有到下一个调仓日；
 *   - 缺失价格按现金处理，不做复杂的停牌/主力切换处理。
 *
 * 用法：
 *   node scripts/backtest-xs-momentum.mjs [--from=2015-01-01] [--to=2026-11-30]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = path.join(ROOT, 'tmp', 'cache-weighted-10y.json')
const COST_RATE = 0.001
const FROM = (() => {
  const arg = process.argv.find((a) => a.startsWith('--from='))
  return arg ? arg.slice(7) : null
})()
const TO = (() => {
  const arg = process.argv.find((a) => a.startsWith('--to='))
  return arg ? arg.slice(5) : null
})()

const round = (n, d = 2) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null)

function load() {
  const cache = JSON.parse(fs.readFileSync(CACHE, 'utf8'))
  const bars = cache.bars || {}
  const byVar = new Map()
  const dates = new Set()
  for (const [v, rows] of Object.entries(bars)) {
    if (!Array.isArray(rows) || rows.length < 80) continue
    const m = new Map()
    for (const r of rows) {
      if (!r?.date || !(r.c > 0)) continue
      m.set(r.date, r)
      dates.add(r.date)
    }
    byVar.set(v.toUpperCase(), m)
  }
  return { byVar, dates: [...dates].sort() }
}

function pctChange(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && b > 0 ? a / b - 1 : NaN
}

function mean(arr) {
  const vals = arr.filter(Number.isFinite)
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : NaN
}

function stdev(arr) {
  const vals = arr.filter(Number.isFinite)
  if (vals.length < 2) return NaN
  const m = mean(vals)
  return Math.sqrt(vals.reduce((a, b) => a + (b - m) ** 2, 0) / (vals.length - 1))
}

/**
 * 运行一个参数组合。
 * @param {object} opts {lookback, rebalance, maFilter, topPct, gross}
 */
function run(byVar, dates, opts) {
  const { lookback, rebalance, maFilter, topPct, gross } = opts
  const symbols = [...byVar.keys()]
  let equity = 1
  let peak = 1
  let maxDD = 0
  let prevWeights = new Map()
  let weights = new Map()
  let pendingWeights = null
  let lastRebalance = -Infinity
  let turnoverTotal = 0
  const daily = []
  const yearly = new Map()
  const longContrib = []
  const shortContrib = []

  for (let i = 1; i < dates.length; i++) {
    const day = dates[i]
    const prevDay = dates[i - 1]

    if (i - lastRebalance >= rebalance && i >= Math.max(lookback, 60) + 1) {
      const candidates = []
      for (const v of symbols) {
        const m = byVar.get(v)
        const cur = m.get(day)
        if (!cur) continue
        const past = m.get(dates[i - lookback])
        if (!past) continue
        const mom = pctChange(cur.c, past.c)
        if (!Number.isFinite(mom)) continue
        // MA60 用截至信号日的最近 60 个收盘；不足则跳过
        let ma = NaN
        if (maFilter) {
          const closes = []
          for (let j = i; j >= 0 && closes.length < 60; j--) {
            const r = m.get(dates[j])
            if (r?.c > 0) closes.push(r.c)
          }
          ma = mean(closes)
          if (!Number.isFinite(ma)) continue
        }
        candidates.push({ v, mom, close: cur.c, ma })
      }

      const eligibleLong = candidates.filter((x) => !maFilter || x.close > x.ma)
      const eligibleShort = candidates.filter((x) => !maFilter || x.close < x.ma)
      const n = Math.max(1, Math.round(candidates.length * topPct))
      const longs = eligibleLong.slice().sort((a, b) => b.mom - a.mom).slice(0, n)
      const shorts = eligibleShort.slice().sort((a, b) => a.mom - b.mom).slice(0, n)

      const next = new Map()
      if (longs.length) {
        const w = (gross / 2) / longs.length
        for (const x of longs) next.set(x.v, w)
      }
      if (shorts.length) {
        const w = (gross / 2) / shorts.length
        for (const x of shorts) next.set(x.v, -w)
      }

      // 换手成本：新仓与旧仓的绝对差
      let turnover = 0
      for (const v of new Set([...next.keys(), ...weights.keys()])) {
        turnover += Math.abs((next.get(v) || 0) - (weights.get(v) || 0))
      }
      turnoverTotal += turnover
      equity *= (1 - turnover * COST_RATE)

      pendingWeights = next
      lastRebalance = i
    }

    let port = 0
    let lc = 0
    let sc = 0
    for (const [v, w] of weights) {
      const cur = byVar.get(v)?.get(day)
      const prev = byVar.get(v)?.get(prevDay)
      if (!cur || !prev) continue
      const r = pctChange(cur.c, prev.c)
      if (!Number.isFinite(r)) continue
      const contribution = w * r
      port += contribution
      if (w > 0) lc += contribution
      else sc += contribution
    }
    equity *= (1 + port)
    if (pendingWeights) {
      weights = pendingWeights
      pendingWeights = null
    }
    longContrib.push(lc)
    shortContrib.push(sc)
    peak = Math.max(peak, equity)
    maxDD = Math.min(maxDD, equity / peak - 1)
    daily.push({ day, ret: port, equity })
    const y = day.slice(0, 4)
    yearly.set(y, (yearly.get(y) || 1) * (1 + port))
  }

  const returns = daily.map((d) => d.ret).filter(Number.isFinite)
  const years = Math.max(daily.length / 252, 1 / 12)
  const annualized = Math.pow(equity, 1 / years) - 1
  const sharpe = stdev(returns) > 0 ? (mean(returns) / stdev(returns)) * Math.sqrt(252) : null
  const yearReturns = Object.fromEntries([...yearly.entries()].map(([y, v]) => [y, (v - 1) * 100]))
  const lastYear = daily.length ? daily[daily.length - 1].day.slice(0, 4) : null
  return {
    equity,
    totalPct: (equity - 1) * 100,
    annualizedPct: annualized * 100,
    maxDD: maxDD * 100,
    sharpe,
    turnoverTotal,
    yearReturns,
    lastYear,
    longContrib: longContrib.reduce((a, b) => a + b, 0) * 100,
    shortContrib: shortContrib.reduce((a, b) => a + b, 0) * 100,
  }
}

const { byVar, dates } = load()
const filteredDates = dates.filter((d) => (!FROM || d >= FROM) && (!TO || d <= TO))
const variants = [
  { label: '20日/周调/MA60/10%', lookback: 20, rebalance: 5, maFilter: true, topPct: 0.1, gross: 1 },
  { label: '60日/周调/MA60/10%', lookback: 60, rebalance: 5, maFilter: true, topPct: 0.1, gross: 1 },
  { label: '20日/双周/MA60/10%', lookback: 20, rebalance: 10, maFilter: true, topPct: 0.1, gross: 1 },
  { label: '60日/双周/MA60/10%', lookback: 60, rebalance: 10, maFilter: true, topPct: 0.1, gross: 1 },
  { label: '20日/周调/无MA/10%', lookback: 20, rebalance: 5, maFilter: false, topPct: 0.1, gross: 1 },
  { label: '60日/周调/无MA/10%', lookback: 60, rebalance: 5, maFilter: false, topPct: 0.1, gross: 1 },
  { label: '20日/周调/MA60/20%', lookback: 20, rebalance: 5, maFilter: true, topPct: 0.2, gross: 1 },
  { label: '60日/周调/MA60/20%', lookback: 60, rebalance: 5, maFilter: true, topPct: 0.2, gross: 1 },
  { label: '120日/周调/MA60/10%', lookback: 120, rebalance: 5, maFilter: true, topPct: 0.1, gross: 1 },
  { label: '250日/周调/MA60/10%', lookback: 250, rebalance: 5, maFilter: true, topPct: 0.1, gross: 1 },
  { label: '250日/月调/MA60/10%', lookback: 250, rebalance: 20, maFilter: true, topPct: 0.1, gross: 1 },
]

console.log(`\n  横截面动量回测 · 加权指数 · ${filteredDates[0]} → ${filteredDates[filteredDates.length - 1]}`)
console.log('  口径：多空各半、等权、换手 0.1%/边；不含合约乘数/保证金/换月\n')
console.log('  变体                         年化      总收益     最大回撤   Sharpe  2017年    2022+年化')
for (const v of variants) {
  const r = run(byVar, filteredDates, v)
  const y2017 = r.yearReturns['2017']
  const y2022 = (() => {
    const keys = Object.keys(r.yearReturns).filter((y) => Number(y) >= 2022).sort()
    if (!keys.length) return NaN
    let eq = 1
    for (const y of keys) eq *= 1 + r.yearReturns[y] / 100
    const years = keys.length
    return (Math.pow(eq, 1 / years) - 1) * 100
  })()
  console.log(`  ${v.label.padEnd(28)} ${r.annualizedPct >= 0 ? '+' : ''}${r.annualizedPct.toFixed(1)}%  ${r.totalPct >= 0 ? '+' : ''}${r.totalPct.toFixed(1)}%  ${r.maxDD.toFixed(1)}%  ${r.sharpe ? r.sharpe.toFixed(2) : '—'}  ${Number.isFinite(y2017) ? (y2017 >= 0 ? '+' : '') + y2017.toFixed(1) + '%' : '—'}  ${Number.isFinite(y2022) ? (y2022 >= 0 ? '+' : '') + y2022.toFixed(1) + '%' : '—'}`)
}
