#!/usr/bin/env node
/**
 * P1：后台刷新 reject 必须进入失败计数/熔断，不能被静默吞掉。
 *
 * fetchBars 注入失败、fetchQuoteBar 注入 reject，专门覆盖 refreshDaily 的 reject 分支。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { createTrendRuntime } from '../trend-runtime.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trend-p1-refresh-'))
const cache = path.join(tmp, 'cache.json')
const n = 140
const end = new Date('2026-11-13')
const closes = Array.from({ length: n }, (_, i) => 100 + 0.3 * i)
const bars = closes.map((c, i) => {
  const d = new Date(end); d.setDate(d.getDate() - (n - 1 - i))
  const o = i ? closes[i - 1] : c
  return { date: d.toISOString().slice(0, 10), o, c, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, v: 6000 }
})
fs.writeFileSync(cache, JSON.stringify({ updatedAt: new Date('2026-11-12T09:00:00+08:00').getTime(), bars: { RB: bars } }))

let clock = new Date('2026-11-13T10:00:00+08:00')
let fail = false
let quoteCalls = 0
const rt = createTrendRuntime({
  codes: ['RB0'],
  catalogByCode: new Map([['RB0', { label: '螺纹' }]]),
  sectorOf: () => '黑色',
  fetchSnapshots: async () => [{ code: 'RB0', last: closes[n - 1], quoteAt: clock.getTime() }],
  fetchBars: async () => {
    if (fail) throw new Error('bar down')
    return []
  },
  fetchQuoteBar: async () => {
    quoteCalls += 1
    throw new Error('quote down')
  },
  now: () => clock,
  journal: { write: () => true },
  cacheFile: cache,
  suppressFile: path.join(tmp, 'suppress.json'),
  startFile: path.join(tmp, 'start.json'),
})

const first = await rt.tick()
assert.equal(first.ok, true, '首次预热应返回正常响应')
assert.ok(rt.state.levels.size > 0, '首次 tick 应生成监控位，后续才会走后台刷新')

fail = true
for (const hour of ['14:01', '14:32', '15:33']) {
  clock = new Date(`2026-11-13T${hour}:00+08:00`)
  await rt.tick()
  if (rt.state.refreshing) await rt.state.refreshing
}

assert.equal(rt.state.refreshFailures, 3, '后台 reject 应累计 3 次失败')
assert.equal(rt.state.lastRefreshOk, false, '后台 reject 应标记 lastRefreshOk=false')
assert.ok(String(rt.state.lastError || '').includes('quote down'), '应保留后台异常文案')
assert.ok(rt.state.pausedUntil > clock.getTime(), '连续 3 次失败后应进入熔断')
assert.ok(quoteCalls >= 3, '注入的 fetchQuoteBar 应被调用')
console.log('  ✓ 后台刷新 reject：失败计数、lastError、熔断均生效')
console.log('  ✓ fetchQuoteBar 注入路径已覆盖')
fs.rmSync(tmp, { recursive: true, force: true })
