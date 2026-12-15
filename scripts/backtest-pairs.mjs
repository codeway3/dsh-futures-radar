#!/usr/bin/env node
/**
 * 配对交易近似回测。
 *
 * 配对：RB/HC、Y/P、M/RM、FG/SA、SF/SM、L/PP。
 * 信号：60 日对数比价 Z-score；|Z| >= entry 时反向做多/做空价差。
 * 出场：|Z| <= exit、最大持有 20 日、或 |Z| >= stop 风控出场。
 *
 * 数据：tmp/cache-main-10y.json 或 tmp/cache-weighted-10y.json。
 * 口径：两条腿各 50% 名义，合计 100%；信号次日开盘入场/出场；
 *       每腿单边 0.1% 成本；未模拟两腿保证金、换月和冲击成本。
 *
 * 用法：
 *   node scripts/backtest-pairs.mjs [--data=main|weighted] [--entry=2] [--exit=0.5]
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDatasetJson } from './lib/datasets.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = (() => {
  const arg = process.argv.find((a) => a.startsWith('--data='))
  return arg ? arg.slice(7) : 'main'
})()
const ENTRY = (() => {
  const arg = process.argv.find((a) => a.startsWith('--entry='))
  return arg ? Number(arg.slice(8)) : 2
})()
const EXIT = (() => {
  const arg = process.argv.find((a) => a.startsWith('--exit='))
  return arg ? Number(arg.slice(7)) : 0.5
})()
const CACHE_ID = DATA === 'weighted' ? 'weighted-daily' : 'main-daily'
const LOOKBACK = 60
const MAX_HOLD = 20
const STOP_Z = 3.5
const COST_PER_LEG_SIDE = 0.001
const PAIRS = [
  { a: 'RB', b: 'HC', label: '卷螺 RB/HC' },
  { a: 'Y', b: 'P', label: '豆棕油 Y/P' },
  { a: 'M', b: 'RM', label: '豆菜粕 M/RM' },
  { a: 'FG', b: 'SA', label: '玻璃纯碱 FG/SA' },
  { a: 'SF', b: 'SM', label: '硅铁锰硅 SF/SM' },
  { a: 'L', b: 'PP', label: '塑料 PP L/PP' },
]

function load() {
  const raw = readDatasetJson(CACHE_ID)
  return raw.bars || raw
}

function mean(a) {
  return a.reduce((x, y) => x + y, 0) / a.length
}
function stdev(a) {
  if (a.length < 2) return NaN
  const m = mean(a)
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1))
}

function runPair(bars, pair) {
  const A = bars[pair.a]
  const B = bars[pair.b]
  if (!Array.isArray(A) || !Array.isArray(B)) return null
  const ma = new Map(A.map((r) => [r.date, r]))
  const mb = new Map(B.map((r) => [r.date, r]))
  const dates = [...ma.keys()].filter((d) => mb.has(d)).sort()
  if (dates.length < LOOKBACK + 30) return null
  const ratios = dates.map((d) => {
    const a = ma.get(d)
    const b = mb.get(d)
    return a.c > 0 && b.c > 0 ? a.c / b.c : NaN
  })

  const zAt = (i) => {
    if (i < LOOKBACK) return NaN
    const hist = ratios.slice(i - LOOKBACK, i).filter(Number.isFinite)
    if (hist.length < LOOKBACK - 5) return NaN
    const m = mean(hist)
    const s = stdev(hist)
    if (!(s > 0)) return NaN
    return (ratios[i] - m) / s
  }

  const trades = []
  let pos = null
  let i = LOOKBACK
  while (i < dates.length - 1) {
    if (pos) {
      const z = zAt(i)
      const age = i - pos.entryIndex
      const exitSignal = Number.isFinite(z) && Math.abs(z) <= EXIT
      const stopSignal = Number.isFinite(z) && Math.abs(z) >= STOP_Z
      if (exitSignal || stopSignal || age >= MAX_HOLD) {
        const exitIndex = i + 1
        if (exitIndex >= dates.length) break
        const da = dates[exitIndex]
        const ea = ma.get(da)
        const eb = mb.get(da)
        if (!ea || !eb) { i += 1; continue }
        const ra = ea.o / pos.entryA - 1
        const rb = eb.o / pos.entryB - 1
        const spread = pos.dir > 0 ? ra - rb : rb - ra
        const gross = 0.5 * spread
        const cost = 2 * COST_PER_LEG_SIDE // 两腿 × 开平
        const net = gross - cost
        trades.push({
          ...pos, exitDate: da, exitA: ea.o, exitB: eb.o,
          exitZ: z, exitReason: stopSignal ? 'stop' : exitSignal ? 'z' : 'hold',
          pnlPct: net * 100, spreadPct: spread * 100,
        })
        pos = null
        i = exitIndex + 1
        continue
      }
      i += 1
      continue
    }

    const z = zAt(i)
    if (!Number.isFinite(z) || Math.abs(z) < ENTRY) { i += 1; continue }
    const entryIndex = i + 1
    if (entryIndex >= dates.length) break
    const de = dates[entryIndex]
    const ea = ma.get(de)
    const eb = mb.get(de)
    if (!ea || !eb || !(ea.o > 0) || !(eb.o > 0)) { i += 1; continue }
    pos = {
      pair: `${pair.a}/${pair.b}`, label: pair.label,
      dir: z < 0 ? 1 : -1, // +1: 多 A 空 B；-1: 空 A 多 B
      entryDate: de, entryIndex, entryA: ea.o, entryB: eb.o, entryZ: z,
    }
    i = entryIndex + 1
  }

  // 未平仓按最后收盘价平掉
  if (pos && dates.length) {
    const da = dates[dates.length - 1]
    const ea = ma.get(da)
    const eb = mb.get(da)
    if (ea && eb) {
      const ra = ea.c / pos.entryA - 1
      const rb = eb.c / pos.entryB - 1
      const spread = pos.dir > 0 ? ra - rb : rb - ra
      const net = 0.5 * spread - 2 * COST_PER_LEG_SIDE
      trades.push({ ...pos, exitDate: da, exitA: ea.c, exitB: eb.c, exitZ: zAt(dates.length - 1), exitReason: 'eod', pnlPct: net * 100, spreadPct: spread * 100 })
    }
  }
  return summarize(trades, pairMarks(trades, dates, ma, mb))
}

/** 持仓期逐日盯市（价差按两腿收盘价重估），用于最大回撤。 */
function pairMarks(trades, dates, ma, mb) {
  let eq = 1
  let ti = 0
  const marks = []
  for (const d of dates) {
    while (ti < trades.length && trades[ti].exitDate <= d) {
      eq *= 1 + trades[ti].pnlPct / 100
      ti += 1
    }
    let marked = eq
    const t = trades[ti]
    if (t && t.entryDate <= d && d < t.exitDate) {
      const a = ma.get(d)
      const b = mb.get(d)
      if (a && b) {
        const ra = a.c / t.entryA - 1
        const rb = b.c / t.entryB - 1
        const spread = t.dir > 0 ? ra - rb : rb - ra
        const net = 0.5 * spread - 2 * COST_PER_LEG_SIDE
        marked = eq * (1 + net)
      }
    }
    marks.push(marked)
  }
  return marks
}

function summarize(trades, marks = null) {
  let eq = 1
  let peak = 1
  let maxDD = 0
  const yearly = new Map()
  for (const t of trades) {
    eq *= 1 + t.pnlPct / 100
    peak = Math.max(peak, eq)
    maxDD = Math.min(maxDD, eq / peak - 1)
    const y = t.entryDate.slice(0, 4)
    yearly.set(y, (yearly.get(y) || 1) * (1 + t.pnlPct / 100))
  }
  if (Array.isArray(marks) && marks.length > 0) {
    peak = 1
    maxDD = 0
    for (const m of marks) {
      peak = Math.max(peak, m)
      maxDD = Math.min(maxDD, m / peak - 1)
    }
  }
  const wins = trades.filter((t) => t.pnlPct > 0)
  const losses = trades.filter((t) => t.pnlPct <= 0)
  const gw = wins.reduce((a, t) => a + t.pnlPct, 0)
  const gl = Math.abs(losses.reduce((a, t) => a + t.pnlPct, 0))
  const first = trades[0]?.entryDate
  const last = trades[trades.length - 1]?.exitDate
  const years = first && last ? Math.max((Date.parse(last) - Date.parse(first)) / 86400000 / 365.25, 1 / 12) : 1
  return {
    trades: trades.length,
    winRate: trades.length ? wins.length / trades.length * 100 : 0,
    profitFactor: gl > 0 ? gw / gl : null,
    totalPct: (eq - 1) * 100,
    annualizedPct: (Math.pow(eq, 1 / years) - 1) * 100,
    maxDD: maxDD * 100,
    avgPct: trades.length ? trades.reduce((a, t) => a + t.pnlPct, 0) / trades.length : 0,
    years,
    yearly: Object.fromEntries([...yearly.entries()].map(([y, v]) => [y, (v - 1) * 100])),
    tradesList: trades,
  }
}

const bars = load()
console.log(`\n  配对交易回测 · ${DATA} · entry ${ENTRY} / exit ${EXIT} / stop ${STOP_Z} / hold ${MAX_HOLD}`)
console.log('  两腿各 50% 名义；每腿单边 0.1% 成本；未模拟保证金和换月\n')
console.log('  配对              交易   胜率     PF     年化      最大回撤   2017年    2022年')
for (const pair of PAIRS) {
  const r = runPair(bars, pair)
  if (!r) { console.log(`  ${pair.label.padEnd(18)} 数据不足`); continue }
  const y17 = r.yearly['2017']
  const y22 = r.yearly['2022']
  console.log(`  ${pair.label.padEnd(18)} ${String(r.trades).padStart(3)}  ${r.winRate.toFixed(1).padStart(5)}%  ${r.profitFactor ? r.profitFactor.toFixed(2) : '—'}  ${r.annualizedPct >= 0 ? '+' : ''}${r.annualizedPct.toFixed(1)}%  ${r.maxDD.toFixed(1)}%  ${Number.isFinite(y17) ? (y17 >= 0 ? '+' : '') + y17.toFixed(1) + '%' : '—'}  ${Number.isFinite(y22) ? (y22 >= 0 ? '+' : '') + y22.toFixed(1) + '%' : '—'}`)
}
