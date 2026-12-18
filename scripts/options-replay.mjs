#!/usr/bin/env node
/**
 * 期权复盘工具：读取落盘的触发事件与 5 秒快照，不需要启动雷达或请求行情。
 *
 * 用法：
 *   node scripts/options-replay.mjs --date=2026-12-17
 *   node scripts/options-replay.mjs --date=2026-12-17 --code=a2703C5400 --step=30
 *   node scripts/options-replay.mjs --date=2026-12-17 --product=cu --from=09:30 --to=10:30
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { shanghaiDate } from '../options-model.js'

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') process.exit(0)
})

const optionsDir = path.join(
  process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  'futures-radar',
  'options',
)

function parseArgs(argv) {
  const out = { dir: optionsDir, step: 60 }
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      out.help = true
      continue
    }
    if (arg === '--events-only') {
      out.eventsOnly = true
      continue
    }
    const m = arg.match(/^--([a-z-]+)=(.*)$/)
    if (!m) throw new Error(`无法识别参数：${arg}（使用 --help 查看用法）`)
    out[m[1]] = m[2]
  }
  return out
}

function usage() {
  console.log([
    '期权复盘工具（只读本地文件）',
    '',
    '用法：',
    '  node scripts/options-replay.mjs --date=YYYY-MM-DD [选项]',
    '',
    '选项：',
    '  --date=YYYY-MM-DD    交易日，默认今天（上海时间）',
    '  --code=CODE          只看指定期权合约，可重复用逗号分隔',
    '  --product=a          只看某个品种（如 a / cu / ta）',
    '  --from=HH:MM         快照起始时间',
    '  --to=HH:MM           快照结束时间',
    '  --step=60            快照抽样间隔秒数，默认 60',
    '  --events-only        只输出触发时间轴，不读快照',
    '  --dir=PATH           期权数据目录，默认 ~/.dsh/futures-radar/options',
    '',
    '示例：',
    '  node scripts/options-replay.mjs --date=2026-12-17',
    '  node scripts/options-replay.mjs --date=2026-12-17 --code=a2703C5400 --step=30',
    '  node scripts/options-replay.mjs --date=2026-12-17 --product=cu --from=09:30 --to=10:30',
  ].join('\n'))
}

const timeText = (ms) => new Date(ms).toLocaleTimeString('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour12: false,
})
const pct = (v) => (Number.isFinite(Number(v)) ? `${(Number(v) * 100).toFixed(1)}%` : '—')
const money = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2).replace(/\.?0+$/, '') : '—')

function readEvents({ dir, date, product, codes }) {
  const file = path.join(dir, 'events.jsonl')
  const out = []
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    console.error(`找不到事件文件：${file}`)
    return out
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event?.type !== 'option') continue
    if (shanghaiDate(new Date(event.at)) !== date) continue
    if (product && !String(event.underlying || '').toLowerCase().startsWith(product)) continue
    if (codes.size && !codes.has(String(event.code || '').toUpperCase())) continue
    out.push(event)
  }
  out.sort((a, b) => (a.at || 0) - (b.at || 0))
  return out
}

async function readSnapshots({ dir, date, codes, fromMs, toMs, stepSec }) {
  const file = path.join(dir, 'snapshots', `${date}.ndjson.gz`)
  if (!fs.existsSync(file)) {
    console.error(`找不到快照文件：${file}`)
    return
  }
  console.log(`\n## 快照路径（${codes.size ? '指定合约' : '全部合约'}，每 ${stepSec}s 抽样）`)
  console.log('时间     合约          标的      买/卖          最新      期权涨幅   IV       Γ贡献   状态')
  const rl = readline.createInterface({
    input: fs.createReadStream(file).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  })
  let lastSampleAt = -Infinity
  for await (const line of rl) {
    if (!line.trim()) continue
    let tick
    try {
      tick = JSON.parse(line)
    } catch {
      continue
    }
    if (tick.t < fromMs || tick.t > toMs) continue
    if (tick.t - lastSampleAt < stepSec * 1000) continue
    const rows = (tick.r || []).filter((row) => !codes.size || codes.has(String(row.c || '').toUpperCase()))
    if (!rows.length) continue
    lastSampleAt = tick.t
    for (const row of rows) {
      console.log([
        timeText(tick.t),
        String(row.c || '').padEnd(13),
        String(row.u || row.p || '').padEnd(9),
        `${money(row.b)}/${money(row.a)}`.padEnd(15),
        money(row.l).padEnd(9),
        pct(row.om).padEnd(8),
        pct(row.iv).padEnd(7),
        pct(row.gc).padEnd(8),
        row.st || '—',
      ].join(' '))
    }
  }
}

let opts
try {
  opts = parseArgs(process.argv.slice(2))
} catch (err) {
  console.error(String(err.message || err))
  process.exitCode = 1
  usage()
  process.exit()
}
if (opts.help) {
  usage()
  process.exit()
}

const date = opts.date || shanghaiDate(new Date())
const dir = path.resolve(opts.dir)
const product = String(opts.product || '').trim().toLowerCase() || null
const codes = new Set(
  String(opts.code || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean),
)
const stepSec = Math.max(1, Number(opts.step) || 60)
const fromMs = opts.from ? Date.parse(`${date}T${opts.from}:00+08:00`) : -Infinity
const toMs = opts.to ? Date.parse(`${date}T${opts.to}:59+08:00`) : Infinity
if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
  console.error('--from/--to 需要使用 HH:MM 格式')
  process.exit(1)
}

console.log(`期权复盘 · ${date} · ${dir}`)
const events = readEvents({ dir, date, product, codes })
console.log(`\n## 触发时间轴（${events.length} 条）`)
if (!events.length) {
  console.log('当天没有匹配的期权触发记录。')
} else {
  for (const event of events) {
    console.log(`${timeText(event.at)}  ${String(event.code || '').padEnd(14)} ${event.name || ''}`)
    console.log(`  ${event.text || event.triggerReason || ''}`)
  }
}

// 没指定合约时，若指定了品种则自动查看该品种在事件里出现过的合约。
if (!codes.size && product) {
  for (const event of events) {
    if (event.code) codes.add(String(event.code).toUpperCase())
  }
}

if (!opts.eventsOnly) {
  if (!codes.size) {
    const sample = events[0]?.code
    console.log('\n提示：要查看盘口快照请加 --code=合约代码' +
      (sample ? `，例如 --code=${sample}` : '') +
      '；加 --product=品种 可自动查看该品种所有触发合约。')
  } else {
    await readSnapshots({ dir, date, codes, fromMs, toMs, stepSec })
  }
}
