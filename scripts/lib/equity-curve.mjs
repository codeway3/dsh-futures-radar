/**
 * 回测逐日盯市权益曲线（共享口径）。
 *
 * 背景：旧的盯市曲线每个品种只有「入场价 / 出场价」两个价格点，
 * 持仓期内的浮亏完全不进 maxDD，导致最大回撤系统性偏小。
 * 本模块改为真正的逐日盯市：
 *   1. 交易日历 = 区间内全部交易日（各品种日期并集），不再只有进出场日；
 *   2. 每个交易日先用当日收盘价更新该品种的「最后价」（当日无行情则沿用上一交易日收盘）；
 *   3. 再对当日持仓按最后价计算浮动盈亏，与已实现权益相加得到盯市权益。
 *
 * 区间口径：起点 = 最早一笔**成交**（accepted）交易的入场日，
 * 终点 = 最晚一笔成交交易的出场日。被风控拒绝（未成交）的交易不占用资金，
 * 不应把区间拉长，也不参与盯市。
 *
 * 与旧实现相比，三处口径变化（结论数字会变，属预期）：
 *   a. 回撤口径：entry/exit 两点 → 逐日盯市（最大回撤通常变大、变准）；
 *   b. 年化分母：原用「全部交易」的出场日撑区间 → 现只用成交交易（区间更贴合实盘资金曲线）；
 *   c. 区间内非持仓日也会入曲线（权益不变，但回撤的极值点更密）。
 */

/** 日期格式：YYYY-MM-DD（缓存里存在带时间的形态，这里统一截断到日）。 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 把行情缓存转成 Map<品种, [{date, c}]>（按日期升序）。
 * @param {Record<string, Array<{date?: string, c?: number}>>} bars
 * @returns {Map<string, Array<{date: string, c: number}>>}
 */
export function buildCloseIndex(bars) {
  const index = new Map()
  if (!bars || typeof bars !== 'object') return index
  for (const [rawVar, rows] of Object.entries(bars)) {
    const v = String(rawVar).toUpperCase()
    if (!Array.isArray(rows) || !rows.length) continue
    const series = []
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue
      const date = typeof r.date === 'string' ? r.date.slice(0, 10) : ''
      if (!DATE_RE.test(date)) continue
      const c = Number(r.c)
      if (!Number.isFinite(c)) continue
      series.push({ date, c })
    }
    if (!series.length) continue
    series.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    index.set(v, series)
  }
  return index
}

/**
 * 取区间内的全部交易日（各品种日期并集）。
 * @param {Map<string, Array<{date: string}>>} closeIndex
 * @param {{from?: string|null, to?: string|null, vars?: Set<string>|null}} [opts]
 * @returns {string[]}
 */
export function buildTradingDays(closeIndex, opts = {}) {
  const { from = null, to = null, vars = null } = opts
  const days = new Set()
  for (const [v, series] of closeIndex.entries()) {
    if (vars && !vars.has(v)) continue
    for (const p of series) {
      if (from && p.date < from) continue
      if (to && p.date > to) continue
      days.add(p.date)
    }
  }
  return [...days].sort()
}

/**
 * 逐日盯市权益曲线。
 *
 * @param {object} opts
 * @param {Array<object>} opts.accepted 成交的交易（需含 var/dir/entryDate/exitDate/entryPrice/lots/multiplier/pnl）
 * @param {Map<string, Array<{date: string, c: number}>>} opts.closeIndex
 * @param {number} opts.startEquity
 * @returns {{curve: number[], maxDD: number, days: number, years: number, firstDay: string|null, lastDay: string|null, dayCount: number}}
 */
export function markToMarketCurve({ accepted, closeIndex, startEquity, maxCarryDays = 10 }) {
  const empty = { curve: [], maxDD: 0, days: 0, years: 1 / 12, firstDay: null, lastDay: null, dayCount: 0, staleMarks: 0 }
  if (!Array.isArray(accepted) || !accepted.length) return empty

  let from = null
  let to = null
  for (const t of accepted) {
    if (!t) continue
    if (!from || (t.entryDate && t.entryDate < from)) from = t.entryDate
    if (!to || (t.exitDate && t.exitDate > to)) to = t.exitDate
  }
  if (!from || !to) return empty

  // 每个（成交过的）品种一个游标：随日期推进记住「当日或之前最后一个收盘价」。
  const trackers = new Map()
  for (const t of accepted) {
    if (!t || trackers.has(t.var)) continue
    trackers.set(t.var, { series: (closeIndex && closeIndex.get(t.var)) || [], i: 0, last: null, lastDate: null })
  }

  const dayList = buildTradingDays(closeIndex, { from, to, vars: new Set(trackers.keys()) })
  if (!dayList.length) return empty
  const dayIndex = new Map(dayList.map((d, i) => [d, i]))

  const pending = accepted
    .slice()
    .sort((a, b) => (a.exitDate < b.exitDate ? -1 : a.exitDate > b.exitDate ? 1 : 0))
  let cursor = 0
  let realizedCash = startEquity
  let peak = startEquity
  let maxDD = 0
  let staleMarks = 0
  const curve = []

  for (const day of dayList) {
    // 1) 当日（含之前）已平仓的先计入已实现权益。
    while (cursor < pending.length && pending[cursor].exitDate <= day) {
      realizedCash += Number(pending[cursor].pnl) || 0
      cursor += 1
    }
    // 2) 更新各品种当日最后价（当日无行情则沿用上一交易日收盘）。
    for (const st of trackers.values()) {
      while (st.i < st.series.length && st.series[st.i].date <= day) {
        st.last = st.series[st.i].c
        st.lastDate = st.series[st.i].date
        st.i += 1
      }
    }
    // 3) 当日持仓的浮动盈亏。
    let mtm = 0
    for (const t of accepted) {
      if (t.entryDate <= day && day < t.exitDate) {
        const st = trackers.get(t.var)
        let c = st && st.last != null ? st.last : t.entryPrice
        // 行情中断时不能无限沿用旧价：超过 maxCarryDays 个交易日按入场价盯市（平），
        // 避免 318 天空洞把一根旧价格当成当天收盘。
        if (st && st.lastDate != null) {
          const age = (dayIndex.get(day) ?? 0) - (dayIndex.get(st.lastDate) ?? 0)
          if (age > maxCarryDays) {
            c = t.entryPrice
            staleMarks += 1
          }
        }
        mtm += t.lots * t.multiplier * (c - t.entryPrice) * t.dir
      }
    }
    const marked = realizedCash + mtm
    peak = Math.max(peak, marked)
    maxDD = Math.min(maxDD, marked / peak - 1)
    curve.push(marked)
  }

  const firstDay = dayList[0]
  const lastDay = dayList[dayList.length - 1]
  const days = (Date.parse(lastDay) - Date.parse(firstDay)) / 86400000
  const years = Math.max(days / 365.25, 1 / 12)
  return { curve, maxDD, days, years, firstDay, lastDay, dayCount: dayList.length, staleMarks }
}
