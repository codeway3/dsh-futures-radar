/**
 * 东方财富加权指数日线抓取（宿主与 CLI 共用）。
 *
 * 2026-11 起 push2his 的 K 线接口会对没有访客 Cookie 的 Node/curl 请求直接断开
 * （Empty reply from server），而带一整套浏览器请求头和访客 Cookie 时仍能正常返回。
 * 这里维护一套进程内访客会话：生成随机访客标识，失败后换新会话重试一次；
 * Cookie 只是随机访客标识，不是账号凭证。
 */
import crypto from 'node:crypto'

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
const FIELDS = 'f51,f52,f53,f54,f55,f56'
const TOKEN = 'fa5fd1943c7b386f172d6893dbfba10b'
const RETRY_DELAY_MS = 400

const hex = (n) => crypto.randomBytes(n).toString('hex').slice(0, n)
const digits = (n) => Array.from({ length: n }, () => crypto.randomInt(0, 10)).join('')
const chars = (n) => {
  const pool = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  return Array.from({ length: n }, () => pool[crypto.randomInt(0, pool.length)]).join('')
}
const pad2 = (n) => String(n).padStart(2, '0')

/** 生成一套东方财富网页使用的随机访客 Cookie。 */
export function buildEastmoneyCookie(now = new Date()) {
  const day = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  const ms = now.getTime()
  return [
    `qgqp_b_id=${hex(32)}`,
    `st_pvi=${digits(14)}`,
    `st_si=${digits(14)}`,
    `st_sp=${encodeURIComponent(`${day} ${time}`)}`,
    'st_inirUrl=',
    'st_sn=1',
    `st_psi=${stamp}${digits(2)}-${digits(12)}-${digits(10)}`,
    'st_asi=delete',
    `st_nvi=${chars(22)}`,
    `nid18=${hex(32)}`,
    `nid18_create_time=${ms}`,
    `gviem=${chars(25)}`,
    `gviem_create_time=${ms}`,
  ].join('; ')
}

let session = null

const newSession = () => ({ cookie: buildEastmoneyCookie(), at: Date.now() })

function headersOf(varLower) {
  const cookie = (session || (session = newSession())).cookie
  return {
    'User-Agent': UA,
    Referer: `https://quote.eastmoney.com/q/159.${varLower}.html`,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': '"Not=A?Brand";v="99", "Google Chrome";v="120", "Chromium";v="120"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"macOS"',
    'sec-fetch-site': 'same-site',
    'sec-fetch-mode': 'no-cors',
    'sec-fetch-dest': 'script',
    Cookie: cookie,
  }
}

const dropSession = () => {
  session = null
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseKlines(klines) {
  const bars = []
  for (const line of Array.isArray(klines) ? klines : []) {
    const [date, o, c, h, l, v] = String(line).split(',')
    const bar = { date, o: Number(o), c: Number(c), h: Number(h), l: Number(l), v: Number(v), source: 'kline' }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    if (![bar.o, bar.c, bar.h, bar.l].every(Number.isFinite)) continue
    bars.push(bar)
  }
  return bars
}

/**
 * 抓取 `159.<varLower>fi` 的加权指数日线。
 * 返回 `{ name, bars }`；上游明确无数据/连续失败时返回 null（调用方保持缓存）。
 * 网络错误会抛出，由调用方计入失败次数并熔断。
 */
export async function fetchEastmoneyKline(varLower, { begin, end, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  const secid = `159.${varLower}fi`
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&ut=${TOKEN}&klt=101&fqt=1`
    + `&beg=${begin}&end=${end}&fields1=f1,f2,f3&fields2=${FIELDS}`

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res
    try {
      res = await fetchImpl(url, {
        headers: headersOf(varLower),
        signal: AbortSignal.timeout?.(timeoutMs),
      })
    } catch (err) {
      dropSession()
      if (attempt === 0) {
        await sleep(RETRY_DELAY_MS)
        continue
      }
      throw err
    }
    if (!res.ok) {
      dropSession()
      if (attempt === 0) {
        await sleep(RETRY_DELAY_MS)
        continue
      }
      throw new Error(`上游 ${res.status}`)
    }
    let json = null
    try {
      json = await res.json()
    } catch {
      json = null
    }
    const data = json?.data
    if (data?.klines?.length) {
      const bars = parseKlines(data.klines)
      if (bars.length) return { name: data.name || varLower, bars }
    }
    // 空响应/空 klines 优先归类为反爬：换一套访客会话再试一次
    dropSession()
    if (attempt === 0) {
      await sleep(RETRY_DELAY_MS)
      continue
    }
  }
  return null
}

/**
 * 报价接口兜底：K 线接口被限流时，至少能补出"当天这一根"加权日线。
 * 只用于已有历史缓存、只缺最新一天的场景；没有历史时无法补全。
 * 返回 `{ date, o, c, h, l, v }`，时间戳来自报价接口的 f124。
 */
export async function fetchEastmoneyQuoteBar(varLower, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const url = 'https://push2.eastmoney.com/api/qt/ulist.np/get'
    + `?secids=159.${varLower}fi&fields=f2,f5,f12,f13,f14,f15,f16,f17,f18,f124`
  try {
    const res = await fetchImpl(url, {
      headers: {
        'User-Agent': UA,
        Referer: `https://quote.eastmoney.com/q/159.${varLower}.html`,
        Accept: '*/*',
      },
      signal: AbortSignal.timeout?.(timeoutMs),
    })
    if (!res.ok) return null
    const json = await res.json()
    const row = json?.data?.diff?.[0]
    if (!row) return null
    const at = Number(row.f124)
    if (!Number.isFinite(at) || at <= 0) return null
    const date = new Date(at * 1000)
    const bar = {
      date: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
      o: Number(row.f17),
      c: Number(row.f2),
      h: Number(row.f15),
      l: Number(row.f16),
      v: Number(row.f5),
      prevClose: Number(row.f18),
      source: 'quote',
    }
    if (![bar.o, bar.c, bar.h, bar.l].every((n) => Number.isFinite(n) && n > 0)) return null
    return bar
  } catch {
    return null
  }
}

const MARKET_IDS = Object.freeze({
  shfe: '113',
  dce: '114',
  czce: '115',
  gfex: '225',
  ine: '142',
})

const easternDate = (seconds) => {
  const d = new Date((Number(seconds) || 0) * 1000 + 8 * 60 * 60 * 1000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/**
 * 全市场快照兜底：东财 push2his K 线被反爬时，`futsseapi` 的合约快照仍然可用。
 * 一次按交易所拉全合约，按持仓量合成品种的当日 OHLC（与加权指数同口径），
 * 只用于补「今天这一根」，不拿它伪造历史。
 *
 * @returns {Promise<{bars: Map<string, object>, date: string|null, failedMarkets: string[]}>}
 */
export async function fetchEastmoneyMarketDaily({
  markets = Object.values(MARKET_IDS),
  timeoutMs = 20000,
  fetchImpl = fetch,
} = {}) {
  const bars = new Map()
  const failedMarkets = []
  let latestDate = null
  for (const market of markets) {
    const list = []
    try {
      for (let page = 0; page < 4; page += 1) {
        const q = new URLSearchParams({
          orderBy: 'dm',
          sort: 'asc',
          pageIndex: String(page),
          pageSize: '500',
          _: String(Date.now()),
        })
        const res = await fetchImpl(`https://futsseapi.eastmoney.com/list/${market}?${q}`, {
          headers: {
            'User-Agent': UA,
            Referer: 'https://qhweb.eastmoney.com/',
            Accept: '*/*',
          },
          signal: AbortSignal.timeout?.(timeoutMs),
        })
        if (!res.ok) throw new Error(`futsseapi ${market} ${res.status}`)
        const json = await res.json()
        const rows = Array.isArray(json?.list) ? json.list : []
        list.push(...rows)
        if (rows.length < 500) break
      }
    } catch (err) {
      failedMarkets.push(`${market}:${String(err?.message || err)}`)
      continue
    }
    for (const row of list) {
      const m = /^([A-Za-z]{1,2})(\d{3,4})$/.exec(String(row?.dm || ''))
      if (!m) continue
      const variety = m[1].toUpperCase()
      const o = Number(row.o)
      const h = Number(row.h)
      const l = Number(row.l)
      const c = Number(row.p)
      const oi = Number(row.ccl)
      if (![o, h, l, c].every((n) => Number.isFinite(n) && n > 0) || !(oi > 0)) continue
      const date = easternDate(row.spsj || row.utime)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
      if (!bars.has(variety)) {
        bars.set(variety, { date, oi: 0, o: 0, h: 0, l: 0, c: 0, v: 0 })
      }
      const acc = bars.get(variety)
      if (date > acc.date) {
        // 跨市场/跨合约日期不一致时，只保留最新交易日，避免混日。
        acc.date = date
        acc.oi = 0
        acc.o = 0
        acc.h = 0
        acc.l = 0
        acc.c = 0
        acc.v = 0
      }
      if (date !== acc.date) continue
      acc.oi += oi
      acc.o += o * oi
      acc.h += h * oi
      acc.l += l * oi
      acc.c += c * oi
      acc.v += Number(row.vol) || 0
      if (!latestDate || date > latestDate) latestDate = date
    }
  }
  const out = new Map()
  for (const [variety, acc] of bars) {
    if (!(acc.oi > 0)) continue
    out.set(variety, {
      date: acc.date,
      o: acc.o / acc.oi,
      h: acc.h / acc.oi,
      l: acc.l / acc.oi,
      c: acc.c / acc.oi,
      v: acc.v,
      source: 'snapshot',
    })
  }
  return { bars: out, date: latestDate, failedMarkets }
}
