#!/usr/bin/env node
/**
 * P1-8：回测逐日盯市权益曲线自测。
 *
 * 旧实现的盯市曲线每个品种只有「入场价 / 出场价」两个点，持仓期内的浮亏
 * 完全不进 maxDD。本测试用一个「入场后中途暴跌、随后原价出场」的构造场景
 * 证明：旧口径报 0 回撤，新口径必须报出真实的持仓期浮亏。
 */
import assert from 'node:assert'
import { buildCloseIndex, buildTradingDays, markToMarketCurve } from './lib/equity-curve.mjs'

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  ✗ ${name}\n    ${err && err.message ? err.message : err}`)
  }
}

const bar = (date, c) => ({ date, o: c, c, h: c, l: c, v: 100 })

// 6 个交易日（跳过周末）：01-05 / 01-06 / 01-07 / 01-08 / 01-09 / 01-12
const BARS = {
  rb: [
    bar('2026-01-05', 100), bar('2026-01-06', 100), bar('2026-01-07', 80),
    bar('2026-01-08', 80), bar('2026-01-09', 120), bar('2026-01-12', 120),
  ],
  hc: [
    bar('2026-01-05', 50), bar('2026-01-06', 50), bar('2026-01-07', 40),
    // 2026-01-08 无行情（停牌/无成交）
    bar('2026-01-09', 60), bar('2026-01-12', 50),
  ],
}

const closeIndex = buildCloseIndex(BARS)

// RB：01-06 入场 100 → 01-09 出场 120（期间 01-07 跌到 80，浮亏 -20）
// HC：01-06 入场 50 → 01-12 出场 50（期间 01-07 跌到 40，01-08 缺价应沿用 40）
const ACCEPTED = [
  {
    var: 'RB', dir: 1, entryDate: '2026-01-06', exitDate: '2026-01-09',
    entryPrice: 100, exitPrice: 120, lots: 1, multiplier: 1, pnl: 20,
  },
  {
    var: 'HC', dir: 1, entryDate: '2026-01-06', exitDate: '2026-01-12',
    entryPrice: 50, exitPrice: 50, lots: 1, multiplier: 1, pnl: 0,
  },
]

const START = 10000
const r = markToMarketCurve({ accepted: ACCEPTED, closeIndex, startEquity: START })

/** 旧口径复刻：只取进出场两点，持仓期浮亏不进回撤。 */
function legacyMaxDD(accepted, startEquity) {
  const dates = new Set()
  for (const t of accepted) { dates.add(t.entryDate); dates.add(t.exitDate) }
  const dayList = [...dates].filter(Boolean).sort()
  const lastClose = new Map()
  const byCode = new Map()
  for (const t of accepted) {
    if (!byCode.has(t.var)) byCode.set(t.var, new Map())
    const m = byCode.get(t.var)
    if (!m.has(t.entryDate)) m.set(t.entryDate, t.entryPrice)
    if (!m.has(t.exitDate)) m.set(t.exitDate, t.exitPrice)
  }
  let realizedCash = startEquity
  let peak = startEquity
  let maxDD = 0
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
  return maxDD
}

check('close index 归一化品种代码并剔除脏数据', () => {
  const idx = buildCloseIndex({
    rb: [bar('2026-01-05', 100), { date: 'bad-date', c: 1 }, { date: '2026-01-06', c: 'x' }, null],
  })
  assert.ok(idx.has('RB'), '品种代码应转大写')
  assert.equal(idx.get('RB').length, 1, '脏日期/非数值收盘/空行都应剔除')
})

check('区间内全部交易日入曲线（不只进出场日）', () => {
  assert.equal(r.dayCount, 5, '01-06/07/08/09/12 共 5 个交易日')
  assert.equal(r.firstDay, '2026-01-06')
  assert.equal(r.lastDay, '2026-01-12')
  assert.equal(r.curve.length, r.dayCount)
})

check('持仓期内暴跌必须计入最大回撤（旧口径报 0）', () => {
  assert.equal(legacyMaxDD(ACCEPTED, START), 0, '旧口径在这组样本下回撤为 0（缺陷复现）')
  assert.ok(r.maxDD < 0, '新口径必须报出负回撤')
  assert.ok(Math.abs(r.maxDD + 0.003) < 1e-9, `新口径回撤应约为 -0.3%，实际 ${r.maxDD}`)
})

check('每日盯市取当日收盘价', () => {
  // 01-07：RB 浮亏 -20、HC 浮亏 -10 → 权益 9970
  assert.equal(r.curve[1], 9970, '01-07 盯市权益应为 10000 - 20 - 10')
  // 01-08：HC 无行情 → 沿用 01-07 收盘 40；RB 仍为 80 → 权益 9970
  assert.equal(r.curve[2], 9970, '01-08 HC 缺价应沿用上一收盘，不得回落到入场价')
  // 01-09：RB 平仓（已实现 +20），HC 反弹到 60（+10）→ 10030
  assert.equal(r.curve[3], 10030, '01-09 应为已实现 20 + HC 浮盈 10')
})

check('出场日当天的权益等于累计已实现盈亏，不重复计算浮盈', () => {
  assert.equal(r.curve[r.curve.length - 1], START + 20, '末日权益应为 10000 + 20')
})

check('年化区间按实际盯市区间计算', () => {
  const expectedDays = (Date.parse('2026-01-12') - Date.parse('2026-01-06')) / 86400000
  assert.equal(r.days, expectedDays)
  assert.equal(r.years, Math.max(expectedDays / 365.25, 1 / 12), '短区间走 1/12 年下限')
})

check('长区间年化按真实跨度计算', () => {
  const longIndex = buildCloseIndex({ RB: [bar('2020-01-02', 100), bar('2021-06-01', 120)] })
  const long = markToMarketCurve({
    accepted: [{
      var: 'RB', dir: 1, entryDate: '2020-01-02', exitDate: '2021-06-01',
      entryPrice: 100, exitPrice: 120, lots: 1, multiplier: 1, pnl: 20,
    }],
    closeIndex: longIndex,
    startEquity: START,
  })
  const expectedDays = (Date.parse('2021-06-01') - Date.parse('2020-01-02')) / 86400000
  assert.equal(long.days, expectedDays)
  assert.ok(Math.abs(long.years - expectedDays / 365.25) < 1e-12, `years 应为 ${expectedDays / 365.25}`)
})

check('无成交交易时返回空曲线', () => {
  const empty = markToMarketCurve({ accepted: [], closeIndex, startEquity: START })
  assert.deepEqual(empty.curve, [])
  assert.equal(empty.maxDD, 0)
  assert.equal(empty.years, 1 / 12)
})

check('buildTradingDays 支持品种过滤', () => {
  const days = buildTradingDays(closeIndex, { from: '2026-01-06', to: '2026-01-12', vars: new Set(['HC']) })
  assert.deepEqual(days, ['2026-01-06', '2026-01-07', '2026-01-09', '2026-01-12'], 'HC 在 01-08 无行情')
})

console.log(`\n  逐日盯市权益曲线自测：${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)
