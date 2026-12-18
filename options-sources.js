/**
 * 新浪商品期权链读取与标准化。
 *
 * 只负责“取到并规范化”期权链；不做检测和交易建议。
 * 数据源：OptionService.getOptionData（与 AKShare 商品期权接口同源）。
 * 注意：该接口没有成交量字段，只有买量/卖量、买价/卖价、最新价、持仓量、
 * 涨跌幅、行权价和合约代码；MVP 不伪造成交量。
 */

const SINA_OPTION_URL =
  'https://stock.finance.sina.com.cn/futures/api/openapi.php/OptionService.getOptionData'
const SINA_REFERER = 'https://stock.finance.sina.com.cn/futures/view/optionsDP.php'
const SINA_OPTION_PAGE = 'https://stock.finance.sina.com.cn/futures/view/optionsDP.php'

export function parseNumber(v) {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  if (!s || s === '-' || s === '--') return null
  const n = Number(s.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** 把接口代码 a2701P5100 规范成展示代码 a2701-P-5100。 */
export function normalizeOptionCode(code, underlying = '') {
  const raw = String(code || '').trim()
  const m = raw.match(/^([A-Za-z]+)(\d{3,4})([CP])(\d+(?:\.\d+)?)$/)
  if (!m) return raw
  return `${m[1].toLowerCase()}${m[2]}-${m[3]}-${m[4]}`
}

/**
 * 解析 OptionService 返回的 JSON。
 * @param {any} payload
 * @param {{underlying?: string, receivedAt?: number}} [meta]
 */
export function parseOptionChain(payload, meta = {}) {
  const data = payload?.result?.data
  if (!data || !Array.isArray(data.up) || !Array.isArray(data.down)) {
    throw new Error('期权链返回格式异常')
  }
  const underlying = String(meta.underlying || '').toLowerCase()
  const receivedAt = Number(meta.receivedAt) || Date.now()
  const rows = []
  for (const [side, list] of [
    ['C', data.up],
    ['P', data.down],
  ]) {
    for (const raw of list) {
      if (!Array.isArray(raw) || raw.length < 8) continue
      // 2026-12 新浪 down 行在部分时点少了行权价字段，只剩 8 列：
      // [买量, 买价, 最新价, 卖价, 卖量, 持仓量, 涨跌, 合约代码]。
      // 兼容旧 9 列（第 8 列行权价、第 9 列代码）。
      const hasStrikeColumn = raw.length >= 9
      const code = String((hasStrikeColumn ? raw[8] : raw[7]) || '').trim()
      if (!code) continue
      const last = parseNumber(raw[2])
      const changePct = parseNumber(raw[6])
      const strikeFromCode = Number((code.match(/[CP](\d+(?:\.\d+)?)$/i) || [])[1])
      const strike = hasStrikeColumn ? parseNumber(raw[7]) : (Number.isFinite(strikeFromCode) ? strikeFromCode : null)
      if (!(strike > 0)) continue
      rows.push({
        side,
        code,
        display: normalizeOptionCode(code, underlying),
        underlying: underlying || code.replace(/([CP])\d+(?:\.\d+)?$/i, ''),
        strike,
        bid: parseNumber(raw[1]),
        ask: parseNumber(raw[3]),
        last,
        bidSize: parseNumber(raw[0]),
        askSize: parseNumber(raw[4]),
        openInterest: parseNumber(raw[5]),
        changePct,
        // 接口没有成交量字段，显式留空，避免 UI 把买量当成交量。
        volume: null,
        receivedAt,
        source: 'sina',
      })
    }
  }
  rows.sort((a, b) => {
    if (a.side !== b.side) return a.side === 'C' ? -1 : 1
    return a.strike - b.strike
  })
  return rows
}

export function optionChainUrl({ product, exchange, underlying }) {
  const q = new URLSearchParams({
    type: 'futures',
    product: String(product),
    exchange: String(exchange),
    pinzhong: String(underlying),
  })
  return `${SINA_OPTION_URL}?${q.toString()}`
}

/** 从新浪期权品种页读取当前最近合约月份（option_suffix 的第一个选项）。 */
export function parseNearestOptionUnderlying(html) {
  const text = String(html || '')
  const m = text.match(/id=["']option_suffix["'][^>]*data-value=["']([A-Za-z]+\d{3,4})["']/i)
  return m ? m[1].toLowerCase() : null
}

export async function fetchNearestOptionUnderlying({ sinaProduct, exchange, fetchText }) {
  const url = `${SINA_OPTION_PAGE}/${encodeURIComponent(sinaProduct)}/${encodeURIComponent(exchange)}`
  const html = await fetchText(url)
  const underlying = parseNearestOptionUnderlying(html)
  if (!underlying) throw new Error(`无法读取 ${sinaProduct}/${exchange} 的最近期权月份`)
  return underlying
}

/**
 * 从完整期权链选出每个品种要追踪的 6 个合约：
 * - 看涨方向：离标的价最近的 2 个行权价；
 * - 看跌方向：离标的价最近的 2 个行权价；
 * - 剩余合约中持仓量最大的 2 个。
 *
 * 如果某方向不足 2 个，会用最近的其他合约补足；最终最多 6 个。
 * 这个选择只决定“看哪些合约”，不决定信号；完整链仍在 API 返回中保留。
 */
export function selectOptionContracts(rows, underlyingPrice, limit = 6) {
  const list = (rows || []).filter((r) => r && r.code && r.side && (r.strike > 0))
  const price = Number(underlyingPrice)
  const selected = new Map()
  const add = (row, selection) => {
    if (!row || selected.has(row.code)) return
    selected.set(row.code, { ...row, selection })
  }
  const byDistance = (a, b) => {
    const da = Number.isFinite(price) ? Math.abs(a.strike - price) : a.strike
    const db = Number.isFinite(price) ? Math.abs(b.strike - price) : b.strike
    return da - db || a.strike - b.strike || a.code.localeCompare(b.code)
  }
  const calls = list.filter((r) => r.side === 'C').sort(byDistance)
  const puts = list.filter((r) => r.side === 'P').sort(byDistance)
  for (const row of calls.slice(0, 2)) add(row, 'near')
  for (const row of puts.slice(0, 2)) add(row, 'near')
  if (selected.size < 4) {
    for (const row of [...calls, ...puts].sort(byDistance)) {
      if (selected.size >= 4) break
      add(row, 'near')
    }
  }
  const oiRanked = list
    .filter((r) => !selected.has(r.code))
    .sort((a, b) => (Number(b.openInterest) || 0) - (Number(a.openInterest) || 0) || a.code.localeCompare(b.code))
  for (const row of oiRanked) {
    if (selected.size >= limit) break
    add(row, 'oi')
  }
  return Array.from(selected.values()).slice(0, limit)
}

/**
 * 拉取并解析一只标的的期权链。
 * fetchJson 由宿主注入，统一处理超时、Referer 和错误。
 */
export async function fetchOptionChain({ product, exchange, underlying, fetchJson }) {
  const url = optionChainUrl({ product, exchange, underlying })
  const payload = await fetchJson(url, { referer: SINA_REFERER })
  const receivedAt = Date.now()
  return parseOptionChain(payload, { underlying, receivedAt })
}
