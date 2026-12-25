#!/usr/bin/env node
/**
 * 期权异动 MVP 自测。
 *
 * 覆盖：新浪字段归一化、Black-76 价格/IV、临期 Gamma 候选、报价缺失降级、
 * 标的未移动不触发、冷却去重。默认不访问网络。
 */
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  black76,
  impliedVolatility,
  daysToExpiry,
  optionExpiryDate,
} from '../options-model.js'
import {
  normalizeOptionCode,
  parseOptionChain,
  parseNearestOptionUnderlying,
  selectOptionContracts,
} from '../options-sources.js'
import { createOptionsRuntime, isLikelyOpen } from '../options-runtime.js'
import { readLatestSnapshot, recordOptionSnapshot } from '../options-snapshots.js'

let pass = 0
let fail = 0
const tests = []
function test(name, fn) {
  tests.push([name, fn])
}

const AT = Date.parse('2026-12-15T03:25:00Z') // 上海 11:25
const NOW = () => new Date(AT)
const META = { underlying: 'a2701', underlyingName: '豆一', expiry: '2026-12-16', displayName: '豆一期权' }

function initializedStateFile(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-option-state-'))
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify({ initialized: true, lastAlertAt: {}, lastAlertPrice: {}, ...overrides }))
  return file
}

function chain({ bid = '38.000', ask = '39.000', last = '38.500', pct = 108.11, oi = '15653' } = {}) {
  return parseOptionChain(
    {
      result: {
        data: {
          up: [],
          down: [[1, bid, last, ask, 13, oi, pct, 5100, 'a2701P5100']],
        },
      },
    },
    { underlying: 'a2701', receivedAt: Date.now() },
  )
}

function runtime({
  rows = chain(),
  underlying = { code: 'A2701', last: 5067, prevSettle: 5170 },
  meta = META,
  now = NOW,
} = {}) {
  return createOptionsRuntime({
    meta,
    fetchChain: async () => rows,
    fetchUnderlying: async () => underlying,
    now,
    stateFile: initializedStateFile(),
    thresholds: { staleMs: 10 ** 12 },
  })
}

test('代码归一化：a2701P5100 → a2701-P-5100', () => {
  assert.equal(normalizeOptionCode('a2701P5100'), 'a2701-P-5100')
  assert.equal(normalizeOptionCode('CF701P5800'), 'cf701-P-5800')
})

test('新浪期权链字段映射', () => {
  const row = chain()[0]
  assert.equal(row.side, 'P')
  assert.equal(row.code, 'a2701P5100')
  assert.equal(row.display, 'a2701-P-5100')
  assert.equal(row.strike, 5100)
  assert.equal(row.bid, 38)
  assert.equal(row.ask, 39)
  assert.equal(row.last, 38.5)
  assert.equal(row.bidSize, 1)
  assert.equal(row.askSize, 13)
  assert.equal(row.openInterest, 15653)
  assert.equal(row.changePct, 108.11)
  assert.equal(row.volume, null)
})

test('新浪 down 行缺少行权价列时从合约代码还原', () => {
  const rows = parseOptionChain(
    {
      result: {
        data: {
          up: [],
          // 2026-12-15 实测 down 行为 8 列，没有单独的 strike 列。
          down: [[0, '0.000', '0.500', '0.500', 5, 721, 0, 'a2701P3900']],
        },
      },
    },
    { underlying: 'a2701', receivedAt: Date.now() },
  )
  assert.equal(rows[0].side, 'P')
  assert.equal(rows[0].strike, 3900)
  assert.equal(rows[0].display, 'a2701-P-3900')
})

test('新期权品种目录可从页面发现最近月份', () => {
  const html = '<div class="js-select" id="option_suffix" data-value="m2701"><span>m2701</span></div>'
  assert.equal(parseNearestOptionUnderlying(html), 'm2701')
})

test('最近期权 6 个合约：双方向最近 2 个 + 剩余持仓量最大 2 个', () => {
  const rows = [
    { code: 'a2701C4900', side: 'C', strike: 4900, openInterest: 1 },
    { code: 'a2701C5000', side: 'C', strike: 5000, openInterest: 1 },
    { code: 'a2701C5100', side: 'C', strike: 5100, openInterest: 1 },
    { code: 'a2701C5200', side: 'C', strike: 5200, openInterest: 1 },
    { code: 'a2701P4900', side: 'P', strike: 4900, openInterest: 1 },
    { code: 'a2701P5000', side: 'P', strike: 5000, openInterest: 1 },
    { code: 'a2701P5100', side: 'P', strike: 5100, openInterest: 1 },
    { code: 'a2701P5200', side: 'P', strike: 5200, openInterest: 1 },
    { code: 'a2701C5300', side: 'C', strike: 5300, openInterest: 999 },
    { code: 'a2701P5300', side: 'P', strike: 5300, openInterest: 888 },
  ]
  const selected = selectOptionContracts(rows, 5061, 6)
  assert.equal(selected.length, 6)
  assert.deepEqual(
    selected.filter((r) => r.selection === 'near').map((r) => r.code).sort(),
    ['a2701C5000', 'a2701C5100', 'a2701P5000', 'a2701P5100'].sort(),
  )
  assert.deepEqual(
    selected.filter((r) => r.selection === 'oi').map((r) => r.code).sort(),
    ['a2701C5300', 'a2701P5300'].sort(),
  )
})

test('到期天数：a2701 在 12-15 剩 1 天', () => {
  assert.equal(daysToExpiry('2026-12-16', new Date(AT)), 1)
})

test('交易所到期规则：DCE 第12交易日、SHFE 倒数第5、CZCE 15日前倒数第3', () => {
  assert.equal(optionExpiryDate('a2701', 'dce-regular'), '2026-12-16')
  assert.equal(optionExpiryDate('rb2701', 'shfe-standard'), '2026-12-25')
  assert.equal(optionExpiryDate('ma2702', 'czce-standard'), '2027-01-13')
})

test('Black-76 看涨/看跌平价与 IV 反解', () => {
  const F = 5067
  const K = 5100
  const T = 1 / 12
  const r = 0.02
  const sigma = 0.3
  const call = black76({ F, K, T, r, sigma, type: 'C' })
  const put = black76({ F, K, T, r, sigma, type: 'P' })
  assert.ok(Math.abs(call.price - put.price - Math.exp(-r * T) * (F - K)) < 1e-6)
  const iv = impliedVolatility({ price: call.price, F, K, T, r, type: 'C' })
  assert.ok(Math.abs(iv - sigma) < 1e-6)
})

test('临期标的下跌 + put 大涨 → Gamma 候选', async () => {
  const rt = runtime()
  const body = await rt.tick()
  assert.equal(body.ok, true)
  assert.equal(body.candidates.length, 1)
  assert.equal(body.alerts.length, 1)
  assert.equal(body.alerts[0].kind, 'option')
  assert.equal(body.alerts[0].code, 'a2701P5100')
  assert.equal(body.rows[0].status, 'candidate')
  assert.ok(body.rows[0].gammaContribution >= 0.15, `gammaContribution=${body.rows[0].gammaContribution}`)
})

test('去掉临近到期条件：DTE 26 天仍可触发，末日期权只是标签', async () => {
  const near = await runtime().tick()
  assert.equal(near.rows[0].nearExpiry, true)
  const rt = runtime({ meta: { ...META, expiry: '2027-01-10' } })
  const body = await rt.tick()
  assert.equal(body.rows[0].dte, 26)
  assert.equal(body.rows[0].nearExpiry, false)
  assert.equal(body.candidates.length, 1)
  assert.equal(body.alerts.length, 1)
})

test('最近期权不按 30 天做专门过滤', async () => {
  const rt = runtime({ meta: { ...META, expiry: '2027-04-13' } })
  const body = await rt.tick()
  assert.equal(body.rows.length, 1)
  assert.equal(body.rows[0].dte, 119)
})

test('提示带标的中文名与具体触发理由', async () => {
  const rt = runtime()
  const body = await rt.tick()
  assert.equal(body.alerts[0].text.includes('豆一'), true)
  assert.equal(body.alerts[0].text.includes('看跌期权触发'), true)
  assert.equal(body.alerts[0].text.includes('阈值'), true)
  assert.equal(body.alerts[0].name.includes('豆一'), true)
})

test('同一 tick 冷却内不重复告警', async () => {
  const rt = runtime()
  await rt.tick()
  const body = await rt.tick()
  assert.equal(body.alerts.length, 0)
  assert.equal(body.candidates.length, 1)
})

test('固定时间到期但价格和状态没有变化，不重复告警', async () => {
  let at = AT
  const rt = createOptionsRuntime({
    meta: META,
    fetchChain: async () => chain(),
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: () => new Date(at),
    stateFile: initializedStateFile(),
    thresholds: { staleMs: 10 ** 12 },
  })
  const first = await rt.tick()
  assert.equal(first.alerts.length, 1)
  at += 15 * 60 * 1000
  const second = await rt.tick()
  assert.equal(second.candidates.length, 1)
  assert.equal(second.alerts.length, 0)
  assert.equal(second.alerts[0], undefined)
})

test('收盘阶段不再发出期权提示', async () => {
  let chainCalls = 0
  let underlyingCalls = 0
  const rt = createOptionsRuntime({
    meta: META,
    fetchChain: async () => {
      chainCalls += 1
      return chain()
    },
    fetchUnderlying: async () => {
      underlyingCalls += 1
      return { code: 'A2701', last: 5067, prevSettle: 5170 }
    },
    now: () => new Date('2026-12-15T07:35:00Z'), // 上海 15:35
    thresholds: { staleMs: 10 ** 12 },
  })
  const body = await rt.tick()
  assert.equal(body.open, false)
  assert.equal(body.status, 'closed')
  assert.equal(body.alerts.length, 0)
  assert.equal(chainCalls, 0)
  assert.equal(underlyingCalls, 0)
})

test('交易时段边界精确到秒', () => {
  assert.equal(isLikelyOpen(new Date('2026-12-15T06:59:59Z')), true) // 14:59:59 上海
  assert.equal(isLikelyOpen(new Date('2026-12-15T07:00:00Z')), false) // 15:00:00 上海
  assert.equal(isLikelyOpen(new Date('2026-12-15T03:30:00Z')), false) // 11:30:00 上海
  assert.equal(isLikelyOpen(new Date('2026-12-15T13:00:00Z')), true) // 21:00:00 上海
})

test('价格较上次触发进一步上涨 20% 才再次告警', async () => {
  let at = AT
  let rows = chain()
  const rt = createOptionsRuntime({
    meta: { ...META, expiry: '2027-01-10' },
    fetchChain: async () => rows,
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: () => new Date(at),
    stateFile: initializedStateFile(),
    thresholds: { staleMs: 10 ** 12 },
  })
  const first = await rt.tick()
  assert.equal(first.alerts.length, 1)
  at += 2 * 60 * 1000
  rows = chain({ bid: '69.000', ask: '71.000', last: '70.000', pct: 300 })
  const second = await rt.tick()
  assert.equal(second.alerts.length, 1)
  assert.equal(second.alerts[0].rearmByPrice, true)
  assert.ok(second.alerts[0].text.includes('大幅变动再触发'))
})

test('当日首次触发用原始低阈值，触发后当日切换为收紧阈值，次交易日重置', async () => {
  let at = AT
  const stateFile = initializedStateFile({ firstTriggerDay: '2026-12-14' })
  const rt = createOptionsRuntime({
    meta: { ...META, expiry: '2027-01-10' },
    fetchChain: async () => chain({ pct: 22 }),
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: () => new Date(at),
    stateFile,
    thresholds: { staleMs: 10 ** 12 },
  })
  const first = await rt.tick()
  assert.equal(first.candidates.length, 1)
  assert.equal(first.alerts.length, 1)
  assert.equal(first.alerts[0].firstTriggerOfDay, true)
  assert.ok(first.alerts[0].text.includes('阈值 0.4%'))
  assert.ok(first.alerts[0].text.includes('阈值 20%'))
  assert.ok(first.alerts[0].text.includes('阈值 15%'))
  assert.ok(first.alerts[0].text.includes('当日首次触发'))
  const second = await rt.tick()
  assert.equal(second.candidates.length, 0)
  assert.equal(second.alerts.length, 0)

  at = Date.parse('2026-12-16T01:05:00Z') // 下一交易日上海 09:05
  const nextDay = await rt.tick()
  assert.equal(nextDay.candidates.length, 1)
  assert.equal(nextDay.alerts.length, 1)
  assert.equal(nextDay.alerts[0].firstTriggerOfDay, true)
})

test('旧状态缺少 firstTriggerDay 时，迁移当天不误判为当日首次触发', async () => {
  const rt = createOptionsRuntime({
    meta: { ...META, expiry: '2027-01-10' },
    fetchChain: async () => chain({ pct: 22 }),
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: NOW,
    stateFile: initializedStateFile({ initialized: undefined, lastAlertAt: { legacy: 1 }, lastAlertPrice: { legacy: 1 } }),
    thresholds: { staleMs: 10 ** 12 },
  })
  const body = await rt.tick()
  assert.equal(body.candidates.length, 0)
  assert.equal(body.alerts.length, 0)
})

test('首次扫描只建立基线，不补发历史触发', async () => {
  let at = AT
  let rows = chain()
  const rt = createOptionsRuntime({
    meta: { ...META, expiry: '2027-01-10' },
    fetchChain: async () => rows,
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: () => new Date(at),
    thresholds: { staleMs: 10 ** 12 },
  })
  const first = await rt.tick()
  assert.equal(first.candidates.length, 1)
  assert.equal(first.alerts.length, 0)
  const second = await rt.tick()
  assert.equal(second.alerts.length, 0)
  at += 2 * 60 * 1000
  rows = chain({ bid: '69.000', ask: '71.000', last: '70.000', pct: 300 })
  const third = await rt.tick()
  assert.equal(third.alerts.length, 1)
  assert.equal(third.alerts[0].rearmByPrice, true)
})

test('同一品种每次扫描最多推送分数最高的一个合约', async () => {
  const base = chain()
  const rows = [
    base[0],
    { ...base[0], code: 'a2701P5099', display: 'a2701-P-5099' },
  ]
  const rt = createOptionsRuntime({
    meta: META,
    fetchChain: async () => rows,
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: NOW,
    stateFile: initializedStateFile(),
    thresholds: { staleMs: 10 ** 12 },
  })
  const body = await rt.tick()
  assert.ok(body.candidates.length >= 2)
  assert.equal(body.alerts.length, 1)
})

test('临期合约每个交易时段最多推送一次', async () => {
  let at = AT
  let rows = chain()
  const rt = createOptionsRuntime({
    meta: META,
    fetchChain: async () => rows,
    fetchUnderlying: async () => ({ code: 'A2701', last: 5067, prevSettle: 5170 }),
    now: () => new Date(at),
    stateFile: initializedStateFile(),
    thresholds: { staleMs: 10 ** 12 },
  })
  const morning = await rt.tick()
  assert.equal(morning.alerts.length, 1)
  at += 2 * 60 * 1000
  rows = chain({ bid: '69.000', ask: '71.000', last: '70.000', pct: 300 })
  const sameSession = await rt.tick()
  assert.equal(sameSession.alerts.length, 0)
  at = Date.parse('2026-12-15T05:35:00Z') // 上海 13:35 下午开盘
  rows = chain()
  const afternoon = await rt.tick()
  assert.equal(afternoon.alerts.length, 1)
  assert.equal(afternoon.alerts[0].nearExpirySessionPush, true)
  assert.ok(afternoon.alerts[0].text.includes('临期合约本期仅提醒一次'))
  const afternoonAgain = await rt.tick()
  assert.equal(afternoonAgain.alerts.length, 0)
})

test('品种最大持仓量低于 500 时降级为观察且不推送', async () => {
  const rt = runtime({ rows: chain({ oi: '400' }) })
  const body = await rt.tick()
  assert.equal(body.candidates.length, 0)
  assert.equal(body.alerts.length, 0)
  assert.equal(body.rows[0].status, 'watch')
  assert.ok(body.rows[0].blockers.some((item) => String(item).includes('品种活跃度')))
})

test('买卖价缺失只进入观察，不进入候选', async () => {
  const rt = runtime({ rows: chain({ bid: '-', ask: '-' }) })
  const body = await rt.tick()
  assert.equal(body.candidates.length, 0)
  assert.equal(body.alerts.length, 0)
  assert.equal(body.rows[0].quality, 'missing')
})

test('标的没有移动时不触发', async () => {
  const rt = runtime({ underlying: { code: 'A2701', last: 5170, prevSettle: 5170 } })
  const body = await rt.tick()
  assert.equal(body.candidates.length, 0)
  assert.equal(body.alerts.length, 0)
})

test('期权前收还原后不满足涨幅阈值时不触发', async () => {
  const rt = runtime({ rows: chain({ last: '19.000', pct: 2.7 }) })
  const body = await rt.tick()
  assert.equal(body.candidates.length, 0)
})

test('无效价格不抛异常', () => {
  const iv = impliedVolatility({ price: 0, F: 5067, K: 5100, T: 1 / 365, r: 0.02, type: 'P' })
  assert.equal(iv, null)
  const out = black76({ F: 0, K: 5100, T: 1 / 365, r: 0.02, sigma: 0.3, type: 'P' })
  assert.equal(out.price, null)
})

test('5 秒快照记录器追加 gzip 行并保留回测字段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-options-snap-'))
  try {
    const row = {
      product: 'a',
      underlyingName: '豆一',
      underlying: { code: 'A2701', last: 5067, prevSettle: 5170 },
      expiry: '2026-12-16',
      code: 'a2701P5100',
      side: 'P',
      strike: 5100,
      bid: 38,
      ask: 39,
      bidSize: 1,
      askSize: 13,
      last: 38.5,
      openInterest: 15653,
      changePct: 108.11,
      dte: 1,
      iv: 0.3,
      gamma: 0.01,
      gammaContribution: 0.7,
      quality: 'ok',
      selection: 'near',
      status: 'candidate',
      optionMove: 1.08,
      underlyingMove: -0.02,
    }
    const first = recordOptionSnapshot({ dir, at: AT, open: true, rows: [row] })
    const second = recordOptionSnapshot({ dir, at: AT + 5000, open: true, rows: [row] })
    assert.ok(first && second)
    const content = zlib.gunzipSync(fs.readFileSync(first.file)).toString('utf8').trim().split('\n')
    assert.equal(content.length, 2)
    const parsed = JSON.parse(content[0])
    assert.equal(parsed.r[0].p, 'a')
    assert.equal(parsed.r[0].n, '豆一')
    assert.equal(parsed.r[0].oi, 15653)
    assert.equal(parsed.r[0].f, 5067)
    assert.equal(recordOptionSnapshot({ dir, at: AT, open: false, rows: [row] }), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('可以从最新快照恢复上一轮盘面', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-options-restore-'))
  const snapDir = path.join(dir, 'snapshots')
  try {
    recordOptionSnapshot({ dir: snapDir, at: AT, open: true, rows: [{ code: 'a2701P5100', product: 'a', underlyingName: '豆一', underlying: { code: 'A2701', last: 5067, prevSettle: 5170 }, bid: 38, ask: 39, last: 38.5, status: 'candidate' }] })
    recordOptionSnapshot({ dir: snapDir, at: AT + 5000, open: true, rows: [{ code: 'a2701P5100', product: 'a', underlyingName: '豆一', underlying: { code: 'A2701', last: 5070, prevSettle: 5170 }, bid: 40, ask: 41, last: 40.5, status: 'watch' }] })
    const snap = await readLatestSnapshot(dir)
    assert.ok(snap)
    assert.equal(snap.at, AT + 5000)
    assert.equal(snap.rows.length, 1)
    assert.equal(snap.rows[0].c, 'a2701P5100')
    assert.equal(snap.rows[0].l, 40.5)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('期权目录覆盖新浪全部可交易商品期权，且品种唯一', () => {
  const list = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'data', 'options-catalog.json'), 'utf8'))
  const products = list.map((item) => item.product)
  assert.equal(new Set(products).size, products.length)
  assert.equal(list.length, 61)
  for (const product of ['au', 'oi', 'ru', 'lc', 'si', 'b', 'rm', 'pg', 'px', 'sh', 'br', 'pk', 'ni', 'sn', 'zn', 'pb', 'ss', 'sc', 'lu', 'ps', 'pt', 'pd']) assert.ok(products.includes(product), `missing ${product}`)
  for (const product of ['pl', 'pr', 'bz', 'j', 'li', 'bc', 'ad', 'cm', 'op']) assert.ok(!products.includes(product), `low-liquidity product still monitored: ${product}`)
  assert.ok(!products.includes('zc'), '动力煤无对应底座期货目录，不纳入期权扫描')
  assert.equal(new Set(list.map((item) => item.expiryRule)).size, 5)
})

for (const [name, fn] of tests) {
  try {
    await fn()
    pass++
    console.log(`  ✓ ${name}`)
  } catch (err) {
    fail++
    console.log(`  ✗ ${name}`)
    console.log(`      ${err?.message || err}`)
  }
}

console.log('')
console.log(`  期权异动自测：${pass} 通过，${fail} 失败`)
if (fail > 0) process.exit(1)
