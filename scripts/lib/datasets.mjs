/**
 * 回测数据集清单与指纹校验。
 *
 * 回测数据体积大（单份 12MB+）且由上游抓取而来，不适合直接进仓库；
 * 入库的是「指纹 + 取数命令」：
 *   - data/backtest-datasets.json 记录每个数据集的 sha256、字节数、覆盖区间与生成命令；
 *   - scripts/fetch-backtest-data.py 按记录的命令重建数据；
 *   - scripts/backtest-data.mjs 校验本地数据与指纹是否一致。
 *
 * 这样任何人克隆仓库后都能按同一份命令重建同一份数据，并先验证指纹，
 * 再复跑同一份回测。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const MANIFEST_PATH = path.join(ROOT, 'data', 'backtest-datasets.json')

/** 读取数据集清单。 */
export function readManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`缺少数据集清单：${MANIFEST_PATH}`)
  }
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'))
}

/** 按 id 取数据集条目。 */
export function datasetById(id, manifest = readManifest()) {
  const found = (manifest.datasets || []).find((d) => d.id === id)
  if (!found) throw new Error(`清单里没有数据集 ${id}`)
  return found
}

/** 文件 sha256（十六进制）。 */
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/**
 * 校验某个数据集：文件是否存在、字节数与 sha256 是否与清单一致。
 * @returns {{id: string, file: string, exists: boolean, bytes: number|null, sha256: string|null,
 *            bytesMatch: boolean|null, sha256Match: boolean|null, ok: boolean}}
 */
export function datasetStatus(id, manifest = readManifest()) {
  const meta = datasetById(id, manifest)
  const file = path.isAbsolute(meta.file) ? meta.file : path.join(ROOT, meta.file)
  if (!fs.existsSync(file)) {
    return {
      id, file: meta.file, exists: false, bytes: null, sha256: null,
      bytesMatch: null, sha256Match: null, ok: false,
    }
  }
  const stat = fs.statSync(file)
  const digest = sha256File(file)
  const bytesMatch = stat.size === meta.bytes
  const sha256Match = digest === meta.sha256
  return {
    id, file: meta.file, exists: true, bytes: stat.size, sha256: digest,
    bytesMatch, sha256Match, ok: bytesMatch && sha256Match,
  }
}

/** 统计一个回测缓存文件的内容特征（品种数、日期范围、K 线根数）。 */
export function describeCache(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const bars = raw && raw.bars && typeof raw.bars === 'object' ? raw.bars : raw
  const varieties = Object.keys(bars || {})
  let dateFrom = null
  let dateTo = null
  let total = 0
  for (const v of varieties) {
    const rows = Array.isArray(bars[v]) ? bars[v] : []
    total += rows.length
    for (const r of rows) {
      // 日线字段是 date，5 分钟线字段是 t；两者都按日期截断。
      const rawDate = typeof r?.date === 'string' ? r.date : typeof r?.t === 'string' ? r.t : ''
      const d = rawDate.slice(0, 10)
      if (!d) continue
      if (!dateFrom || d < dateFrom) dateFrom = d
      if (!dateTo || d > dateTo) dateTo = d
    }
  }
  return { varieties: varieties.length, bars: total, dateFrom, dateTo }
}

/**
 * 读取一个回测数据集的 JSON；缺失时给出可操作的报错（含取数命令）。
 * 数据存在但与清单指纹不一致时，默认直接报错（避免静默换数据集）；
 * 显式设 RADAR_VERIFY_DATA=0 才降级为告警。
 */
export function readDatasetJson(id, manifest = readManifest()) {
  const meta = datasetById(id, manifest)
  const file = path.isAbsolute(meta.file) ? meta.file : path.join(ROOT, meta.file)
  if (!fs.existsSync(file)) {
    throw new Error([
      `缺少回测数据：${meta.file}`,
      `请先取数：${meta.fetch}`,
      `或直接运行：node scripts/backtest-data.mjs --list`,
    ].join('\n'))
  }
  const strict = process.env.RADAR_VERIFY_DATA !== '0'
  const status = datasetStatus(id, manifest)
  if (!status.sha256Match) {
    const msg = `回测数据 ${meta.file} 与清单指纹不一致（期望 ${meta.sha256}，实际 ${status.sha256}）：上游数据已变或本地被改动`
    if (strict) throw new Error(msg)
    console.error(`  ⚠ ${msg}`)
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
