#!/usr/bin/env node
/** 回测数据集指纹工具自测：5 分钟线使用 t 字段，不能把 bars 统计成 0。 */
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describeCache } from './lib/datasets.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-datasets-'))
const file = path.join(tmp, 'cache-5min.json')
fs.writeFileSync(file, JSON.stringify({
  A: [
    { t: '2026-10-08 09:00:00', c: 1 },
    { t: '2026-10-09 09:05:00', c: 2 },
  ],
  B: [{ t: '2026-10-09 09:10:00', c: 3 }],
}))
const desc = describeCache(file)
assert.equal(desc.varieties, 2)
assert.equal(desc.bars, 3)
assert.equal(desc.dateFrom, '2026-10-08')
assert.equal(desc.dateTo, '2026-10-09')
console.log('  ✓ 5 分钟线 t 字段：品种/根数/日期范围统计正确')
fs.rmSync(tmp, { recursive: true, force: true })
