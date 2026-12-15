#!/usr/bin/env node
/**
 * 回测数据集指纹校验 / 清单维护工具。
 *
 * 用法：
 *   node scripts/backtest-data.mjs                 校验全部数据集（缺失或指纹不符 → 退出码 1）
 *   node scripts/backtest-data.mjs --list          列出清单内容与取数命令
 *   node scripts/backtest-data.mjs --json          同上，机器可读输出
 *   node scripts/backtest-data.mjs --hash <file>   打印任意文件的 sha256 与字节数
 *   node scripts/backtest-data.mjs --update <id>   重算某数据集指纹，打印可直接粘回清单的 JSON
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  ROOT, readManifest, datasetById, datasetStatus, sha256File, describeCache,
} from './lib/datasets.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const value = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null
}

const manifest = readManifest()
const datasets = manifest.datasets || []

function cmdList(asJson) {
  if (asJson) {
    console.log(JSON.stringify(manifest, null, 2))
    return 0
  }
  console.log(`\n  回测数据集清单（${manifest.updatedAt || '未标注'}）\n`)
  for (const d of datasets) {
    const st = datasetStatus(d.id, manifest)
    const mark = st.ok ? '✓' : st.exists ? '✗' : '·'
    console.log(`  ${mark} ${d.id} — ${d.file}`)
    console.log(`      取数：${d.fetch}`)
    if (d.source) console.log(`      来源：${d.source}`)
    if (d.usedBy?.length) console.log(`      使用：${d.usedBy.join('、')}`)
    console.log(`      指纹：${d.sha256 ? `${d.sha256.slice(0, 16)}… ${d.bytes} B` : '未记录'}`)
    console.log(`      状态：${st.ok ? '一致' : st.exists ? `指纹不符（实际 ${st.sha256}）` : '本地缺失'}\n`)
  }
  return 0
}

function cmdHash() {
  const file = value('hash')
  if (!file) {
    console.error('  需要 --hash <file>')
    return 2
  }
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file)
  if (!fs.existsSync(abs)) {
    console.error(`  文件不存在：${abs}`)
    return 2
  }
  console.log(JSON.stringify({ file: path.relative(ROOT, abs), bytes: fs.statSync(abs).size, sha256: sha256File(abs) }, null, 2))
  return 0
}

function cmdUpdate() {
  const id = value('update')
  if (!id) {
    console.error('  需要 --update <dataset-id>')
    return 2
  }
  const meta = datasetById(id, manifest)
  const abs = path.isAbsolute(meta.file) ? meta.file : path.join(ROOT, meta.file)
  if (!fs.existsSync(abs)) {
    console.error(`  本地没有 ${meta.file}，先执行：${meta.fetch}`)
    return 2
  }
  const desc = describeCache(abs)
  const next = {
    ...meta,
    bytes: fs.statSync(abs).size,
    sha256: sha256File(abs),
    varieties: desc.varieties,
    dateFrom: desc.dateFrom,
    dateTo: desc.dateTo,
  }
  console.log(JSON.stringify(next, null, 2))
  console.error('\n  ↑ 把这段 JSON 粘回 data/backtest-datasets.json 对应条目即可')
  return 0
}

function cmdVerify(asJson) {
  const rows = datasets.map((d) => ({ ...datasetStatus(d.id, manifest), required: d.required !== false }))
  if (asJson) {
    console.log(JSON.stringify(rows, null, 2))
  } else {
    console.log('')
    for (const r of rows) {
      const flagText = r.ok ? '✓' : r.exists ? '✗' : '·'
      const detail = r.ok ? '指纹一致' : r.exists ? `指纹不符（实际 ${r.sha256}）` : '本地缺失'
      console.log(`  ${flagText} ${r.id.padEnd(16)} ${r.file.padEnd(32)} ${detail}`)
    }
    console.log('')
  }
  const bad = rows.filter((r) => r.required && !r.ok)
  if (bad.length) {
    for (const r of bad) {
      const meta = datasetById(r.id, manifest)
      console.error(`  ! ${r.id} 未就绪：${r.exists ? '指纹与清单不一致' : `缺少 ${r.file}`}`)
      console.error(`    重建：${meta.fetch}`)
      console.error(`    校验：node scripts/backtest-data.mjs`)
    }
    return 1
  }
  console.log('  全部必需数据集就绪\n')
  return 0
}

let code = 0
if (flag('list')) code = cmdList(flag('json'))
else if (flag('hash')) code = cmdHash()
else if (flag('update')) code = cmdUpdate()
else code = cmdVerify(flag('json'))

process.exit(code)
