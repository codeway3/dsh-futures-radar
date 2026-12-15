#!/usr/bin/env node
/** 回归锁：辅2 的 reboundSignal 必须接收整段 series + 下标，不能传单根 bar。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const files = fs.readdirSync(dir).filter((f) => f.startsWith('backtest-') && f.endsWith('.mjs'))
let bad = 0
for (const file of files) {
  const src = fs.readFileSync(path.join(dir, file), 'utf8')
  if (/reboundSignal\(\s*s\[i\]/.test(src)) {
    console.error(`  ✗ ${file}: reboundSignal 收到的是单根 bar，不是 series`)
    bad += 1
  }
}
if (bad > 0) process.exit(1)
console.log(`  ✓ ${files.length} 个回测脚本的 reboundSignal 调用签名正确`)
