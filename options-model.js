/**
 * 期权定价与风险指标（MVP）。
 *
 * 豆一期权是美式行权；MVP 用 Black-76 做扫描代理，只用于发现异动，
 * 不作为精确估值/行权决策。真实交易仍需美式模型和盘口校准。
 *
 * 所有价格单位为元/吨，vega 为波动率变动 1.00 的绝对变化，
 * theta 为年化绝对变化；页面展示时按需换算。
 */
import { isTradingDay } from './trend-runtime.js'

const SQRT_2PI = Math.sqrt(2 * Math.PI)

function normPdf(x) {
  return Math.exp(-0.5 * x * x) / SQRT_2PI
}

/** 标准正态分布 CDF；使用误差函数近似，误差足够用于扫描。 */
function normCdf(x) {
  // Abramowitz-Stegun 7.1.26 的 erf 近似。
  const z = x / Math.SQRT2
  const ax = Math.abs(z)
  const t = 1 / (1 + 0.3275911 * ax)
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-ax * ax)
  const erf = z >= 0 ? y : -y
  return 0.5 * (1 + erf)
}

/** Black-76 期货期权价格与 Greeks。 */
export function black76({ F, K, T, r = 0.02, sigma, type = 'C' }) {
  const fut = Number(F)
  const strike = Number(K)
  const t = Math.max(Number(T) || 0, 0)
  const rate = Number(r) || 0
  const vol = Number(sigma)
  const isCall = String(type).toUpperCase() === 'C'
  if (!(fut > 0) || !(strike > 0)) return { price: null, delta: null, gamma: null, vega: null, theta: null }
  if (t <= 0 || !(vol > 0)) {
    const intrinsic = Math.max(isCall ? fut - strike : strike - fut, 0)
    return {
      price: intrinsic,
      delta: isCall ? (fut > strike ? 1 : 0) : fut < strike ? -1 : 0,
      gamma: 0,
      vega: 0,
      theta: 0,
    }
  }
  const sqrtT = Math.sqrt(t)
  const d1 = (Math.log(fut / strike) + 0.5 * vol * vol * t) / (vol * sqrtT)
  const d2 = d1 - vol * sqrtT
  const df = Math.exp(-rate * t)
  const cdf1 = normCdf(d1)
  const cdf2 = normCdf(d2)
  const cdfN1 = normCdf(-d1)
  const cdfN2 = normCdf(-d2)
  const pdf1 = normPdf(d1)

  const price = isCall
    ? df * (fut * cdf1 - strike * cdf2)
    : df * (strike * cdfN2 - fut * cdfN1)
  const delta = isCall ? df * cdf1 : -df * cdfN1
  const gamma = (df * pdf1) / (fut * vol * sqrtT)
  const vega = df * fut * pdf1 * sqrtT
  const theta = isCall
    ? -df * fut * pdf1 * vol / (2 * sqrtT) - rate * strike * df * cdfN2 + rate * fut * df * cdf1
    : -df * fut * pdf1 * vol / (2 * sqrtT) + rate * strike * df * cdfN2 - rate * fut * df * cdfN1

  return { price, delta, gamma, vega, theta }
}

/** 用二分法从价格反解隐含波动率；无解时返回 null。 */
export function impliedVolatility({ price, F, K, T, r = 0.02, type = 'C' }) {
  const p = Number(price)
  const fut = Number(F)
  const strike = Number(K)
  const t = Math.max(Number(T) || 0, 0)
  if (!(p > 0) || !(fut > 0) || !(strike > 0) || t <= 0) return null
  const isCall = String(type).toUpperCase() === 'C'
  const df = Math.exp(-(Number(r) || 0) * t)
  const intrinsic = df * Math.max(isCall ? fut - strike : strike - fut, 0)
  if (p < intrinsic - 1e-9) return null
  let lo = 1e-4
  let hi = 5
  const hiPrice = black76({ F: fut, K: strike, T: t, r, sigma: hi, type }).price
  if (!(hiPrice > p)) return hi // 极端情况下截断，调用方按模型近似处理
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2
    const val = black76({ F: fut, K: strike, T: t, r, sigma: mid, type }).price
    if (!(val > 0)) {
      lo = mid
      continue
    }
    if (val > p) hi = mid
    else lo = mid
  }
  return (lo + hi) / 2
}

/** 上海本地日期 YYYY-MM-DD，用于到期天数和交易日归属。 */
export function shanghaiDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d)
    const get = (name) => parts.find((p) => p.type === name)?.value || ''
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch {
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, '0')
    const day = String(d.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }
}

/** 自然日到期天数（MVP 展示/阈值用；交易日历由元数据负责）。 */
export function daysToExpiry(expiry, now = new Date()) {
  const a = Date.parse(`${String(expiry)}T00:00:00Z`)
  const b = Date.parse(`${shanghaiDate(now)}T00:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.ceil((a - b) / 86400000)
}

function tradingDaysOfMonth(year, month) {
  const last = new Date(year, month, 0).getDate()
  const out = []
  for (let day = 1; day <= last; day++) {
    const d = new Date(year, month - 1, day, 12)
    if (isTradingDay(d)) out.push(day)
  }
  return out
}

function ymd(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * 根据标的月份和交易所规则计算最近期权的最后交易日。
 * 规则来自交易所常规期权（MVP 不含大商所/郑商所系列期权）：
 * - DCE: 交割月前一个月第 12 个交易日
 * - CZCE: 交割月前一个月 15 日（含）之前倒数第 3 个交易日
 * - CZCE 特殊品种（AP/PX/CJ）: 前两个月最后一个日历日前倒数第 3 个交易日
 * - SHFE: 交割月前一个月倒数第 5 个交易日（燃料油倒数第 10）
 * - GFEX: 交割月前一个月第 5 个交易日
 *
 * @param {string} underlying 例如 a2701 / m2701 / ma2702
 * @param {string} rule dce-regular | czce-standard | czce-early | shfe-standard | shfe-fuel | gfex
 */
export function optionExpiryDate(underlying, rule = 'dce-regular') {
  const m = String(underlying || '').toLowerCase().match(/^[a-z]+(\d{2})(\d{2})$/)
  if (!m) return null
  const year = 2000 + Number(m[1])
  const deliveryMonth = Number(m[2])
  if (!(deliveryMonth >= 1 && deliveryMonth <= 12)) return null

  let baseYear = year
  let baseMonth = deliveryMonth - 1
  if (baseMonth < 1) {
    baseYear -= 1
    baseMonth = 12
  }
  if (rule === 'czce-early') {
    baseMonth -= 1
    if (baseMonth < 1) {
      baseYear -= 1
      baseMonth = 12
    }
  }
  const days = tradingDaysOfMonth(baseYear, baseMonth)
  if (!days.length) return null
  let day = null
  if (rule === 'dce-regular') {
    day = days[11] || null
  } else if (rule === 'shfe-standard') {
    day = days[days.length - 5] || null
  } else if (rule === 'shfe-fuel') {
    day = days[days.length - 10] || null
  } else if (rule === 'gfex') {
    day = days[4] || null
  } else if (rule === 'czce-early') {
    day = days[days.length - 3] || null
  } else {
    // CZCE 常规：前一个月 15 日（含当天）及之前的倒数第 3 个交易日。
    const capped = days.filter((d) => d <= 15)
    day = capped[capped.length - 3] || null
  }
  return day ? ymd(baseYear, baseMonth, day) : null
}
