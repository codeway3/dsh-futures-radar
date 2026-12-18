/**
 * 期权快照记录器。
 *
 * 每次客户端扫描（交易时段默认 5 秒）把当前选中的合约和原始报价写入
 * ~/.dsh/futures-radar/options/snapshots/YYYY-MM-DD.ndjson.gz。
 * 每个 tick 是一条 JSON 行，整个文件由多个 gzip member 拼接，便于追加。
 *
 * 记录的是原始报价与上下文，后续回测可以不依赖实时接口重算 IV/Gamma。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import readline from 'node:readline'
import { shanghaiDate } from './options-model.js'

/** 只保留回测需要的字段，避免把页面状态和长文案反复写入磁盘。 */
function compactRow(row) {
  return {
    p: row.product || null,
    n: row.underlyingName || null,
    u: row.underlying?.code || null,
    x: row.expiry || null,
    c: row.code || null,
    s: row.side || null,
    k: row.strike ?? null,
    b: row.bid ?? null,
    a: row.ask ?? null,
    bs: row.bidSize ?? null,
    as: row.askSize ?? null,
    l: row.last ?? null,
    oi: row.openInterest ?? null,
    cp: row.changePct ?? null,
    f: row.underlying?.last ?? null,
    f0: row.underlying?.prevSettle ?? null,
    dte: row.dte ?? null,
    iv: row.iv ?? null,
    g: row.gamma ?? null,
    gc: row.gammaContribution ?? null,
    q: row.quality || null,
    sel: row.selection || null,
    st: row.status || null,
    om: row.optionMove ?? null,
    um: row.underlyingMove ?? null,
  }
}

/**
 * @param {object} opts
 * @param {string} opts.dir 快照目录
 * @param {number} opts.at 毫秒时间戳
 * @param {boolean} opts.open 是否交易时段
 * @param {object[]} opts.rows 已评估的选中合约
 * @returns {{file:string,date:string,at:number,rows:number}|null}
 */
export function recordOptionSnapshot({ dir, at, open, rows }) {
  if (!dir || !open || !Array.isArray(rows) || !rows.length) return null
  const date = shanghaiDate(new Date(at))
  const file = path.join(dir, `${date}.ndjson.gz`)
  const payload = {
    t: at,
    d: date,
    n: rows.length,
    r: rows.map(compactRow),
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    // 一行一个 gzip member：追加简单，gzip -dc 也能顺序还原所有行。
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload) + '\n'))
    fs.appendFileSync(file, compressed)
    return { file, date, at, rows: rows.length }
  } catch {
    return null
  }
}

export function snapshotDir(optionsDir) {
  return path.join(optionsDir, 'snapshots')
}

/** 读取最新一份快照文件的最后一行；用于插件重载后恢复上一轮盘面。 */
export async function readLatestSnapshot(optionsDir) {
  const dir = snapshotDir(optionsDir)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}\.ndjson\.gz$/.test(name)).sort()
  } catch {
    return null
  }
  const file = names.at(-1)
  if (!file) return null
  const full = path.join(dir, file)
  let last = null
  try {
    const rl = readline.createInterface({
      input: fs.createReadStream(full).pipe(zlib.createGunzip()),
      crlfDelay: Infinity,
    })
    for await (const line of rl) {
      if (line.trim()) last = line
    }
  } catch {
    return null
  }
  if (!last) return null
  try {
    const tick = JSON.parse(last)
    if (!tick || !Array.isArray(tick.r) || !tick.r.length) return null
    return { file: full, date: tick.d, at: tick.t, rows: tick.r }
  } catch {
    return null
  }
}
