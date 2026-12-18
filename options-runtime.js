/**
 * 期权异动扫描（MVP）。
 *
 * 目标：只发现“临近到期、标的快速移动、期权大幅重定价”的候选，
 * 并严格区分“有异动”和“可交易”。不写持仓、不下单、不影响趋势信号。
 *
 * 数据限制：新浪商品期权链没有成交量字段，因此这里只使用买量/卖量、
 * 买价/卖价、持仓量、涨跌幅；不把买量伪造成成交量。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  black76,
  impliedVolatility,
  daysToExpiry,
} from './options-model.js'
import { selectOptionContracts } from './options-sources.js'

export const OPTION_DEFAULTS = {
  nearExpiryDte: 5, // 仅用于“末日期权”标签和颜色，不作为触发条件
  minUnderlyingMove: 0.004, // 标的一日移动
  minOptionMove: 0.2, // 期权一日涨幅
  minOpenInterest: 100,
  maxSpread: 0.05,
  minGammaContribution: 0.15, // Gamma 贡献 / 实际价格变化
  minBidSize: 1,
  minAskSize: 1,
  rearmMove: 0.2, // 期权价格较上次触发价进一步上涨达到该幅度，才再次通知
  staleMs: 30 * 1000,
  riskFreeRate: 0.02,
}

const DEFAULT_SCOPE = {
  product: 'a',
  underlying: 'a2701',
  underlyingName: '豆一',
  displayName: '豆一期权',
  expiry: '2026-12-16',
  exerciseStyle: 'american',
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function pct(v) {
  return Number.isFinite(v) ? (v * 100).toFixed(2) + '%' : '—'
}

export function isLikelyOpen(now) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
    const get = (name) => parts.find((p) => p.type === name)?.value || ''
    const wd = get('weekday')
    if (wd === 'Sat' || wd === 'Sun') return false
    const seconds = Number(get('hour')) * 3600 + Number(get('minute')) * 60 + Number(get('second') || 0)
    return (
      (seconds >= 9 * 3600 && seconds < 11 * 3600 + 30 * 60) ||
      (seconds >= 13 * 3600 + 30 * 60 && seconds < 15 * 3600) ||
      (seconds >= 21 * 3600 && seconds < 23 * 3600)
    )
  } catch {
    return true
  }
}

function readJson(file, fallback) {
  if (!file) return fallback
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value))
  } catch {
    /* 状态写失败不影响扫描 */
  }
}

function appendEvent(file, event) {
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(event) + '\n')
  } catch {
    /* 日志写失败不影响扫描 */
  }
}

export function loadRecent(file, underlying) {
  if (!file) return []
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').slice(-200)
    const out = []
    for (const line of lines) {
      try {
        const event = JSON.parse(line)
        if (event?.type !== 'option' || event.underlying !== underlying) continue
        // 历史版本在收盘后和固定时间点产生的重复事件不再展示。
        if (!isLikelyOpen(new Date(Number(event.at)))) continue
        if (event.repeat && !event.rearmByPrice) continue
        out.push({
          at: event.at,
          kind: 'option',
          code: event.code,
          name: event.name,
          dir: event.dir || (Number(event.pctFast) >= 0 ? 'up' : 'down'),
          level: event.level || (Math.abs(Number(event.pctFast) || 0) >= 50 ? 'major' : 'minor'),
          pctFast: event.pctFast,
          text: event.text,
          nearExpiry: event.nearExpiry,
          repeat: !!event.repeat,
          triggerReason: event.triggerReason || event.text,
        })
      } catch {
        /* 跳过坏行 */
      }
    }
    return out.slice(-20)
  } catch {
    return []
  }
}

/**
 * @param {object} opts
 * @param {object} opts.meta      期权品种/标的元数据
 * @param {() => Promise<object[]>} opts.fetchChain
 * @param {() => Promise<object>} opts.fetchUnderlying
 * @param {() => Date} [opts.now]
 * @param {string|null} [opts.stateFile]
 * @param {string|null} [opts.eventsFile]
 */
export function createOptionsRuntime({
  meta = DEFAULT_SCOPE,
  fetchChain,
  fetchUnderlying,
  now = () => new Date(),
  stateFile = null,
  eventsFile = null,
  thresholds = {},
} = {}) {
  if (typeof fetchChain !== 'function') throw new Error('options runtime 缺少 fetchChain')
  if (typeof fetchUnderlying !== 'function') throw new Error('options runtime 缺少 fetchUnderlying')
  const cfg = { ...OPTION_DEFAULTS, ...thresholds }
  const loaded = readJson(stateFile, {})
  const lastAlertAt = new Map(
    Object.entries(loaded?.lastAlertAt || {}).filter(([, v]) => Number.isFinite(Number(v))),
  )
  const lastAlertPrice = new Map(
    Object.entries(loaded?.lastAlertPrice || {}).filter(([, v]) => Number(v) > 0),
  )
  const state = {
    at: 0,
    status: 'idle',
    scope: {
      product: meta.product || DEFAULT_SCOPE.product,
      underlying: String(meta.underlying || DEFAULT_SCOPE.underlying),
      underlyingName: meta.underlyingName || meta.displayName || DEFAULT_SCOPE.underlyingName,
      displayName: meta.displayName || DEFAULT_SCOPE.displayName,
      expiry: meta.expiry || null,
      exerciseStyle: meta.exerciseStyle || 'american',
      multiplier: Number(meta.multiplier) || null,
    },
    rows: [],
    alerts: [],
    watch: [],
    candidates: [],
    recent: [],
    error: null,
    lastSuccessAt: 0,
    open: false,
    thresholds: cfg,
  }
  state.recent = loadRecent(eventsFile, state.scope.underlying)

  function persist() {
    writeJson(stateFile, {
      lastAlertAt: Object.fromEntries(lastAlertAt),
      lastAlertPrice: Object.fromEntries(lastAlertPrice),
      updatedAt: Date.now(),
    })
  }

  function qualityOf(row, at) {
    if (!row || !(row.bid > 0) || !(row.ask > 0) || !(row.last > 0)) return 'missing'
    if (row.ask <= row.bid) return 'invalid'
    if (row.receivedAt && at - row.receivedAt > cfg.staleMs) return 'stale'
    const mid = (row.bid + row.ask) / 2
    if (!(mid > 0)) return 'missing'
    if ((row.ask - row.bid) / mid > cfg.maxSpread) return 'wide'
    if (!(row.openInterest >= cfg.minOpenInterest)) return 'illiquid'
    if ((row.bidSize || 0) < cfg.minBidSize || (row.askSize || 0) < cfg.minAskSize) return 'thin'
    return 'ok'
  }

  function qualityText(q) {
    return (
      {
        ok: '报价正常',
        missing: '买卖价缺失',
        invalid: '买卖价倒挂',
        stale: '报价过期',
        wide: '买卖价差过大',
        illiquid: '持仓量不足',
        thin: '盘口深度不足',
      }[q] || '报价异常'
    )
  }

  function evaluate(row, underlying, at) {
    const dte = daysToExpiry(state.scope.expiry, now())
    const F = num(underlying?.last)
    const F0 = num(underlying?.prevSettle)
    const quality = qualityOf(row, at)
    const out = {
      code: row.code,
      product: state.scope.product,
      display: row.display,
      name: row.display || row.code,
      underlyingName: state.scope.underlyingName,
      side: row.side,
      strike: row.strike,
      expiry: state.scope.expiry,
      dte,
      nearExpiry: Number.isFinite(dte) && dte >= 0 && dte <= cfg.nearExpiryDte,
      bid: row.bid,
      ask: row.ask,
      bidSize: row.bidSize,
      askSize: row.askSize,
      last: row.last,
      openInterest: row.openInterest,
      changePct: row.changePct,
      quality,
      qualityText: qualityText(quality),
      selection: row.selection || null,
      underlying: {
        code: underlying?.code || meta.underlyingCode || state.scope.underlying,
        last: F,
        prevSettle: F0,
        changePct: F > 0 && F0 > 0 ? (F - F0) / F0 : null,
      },
      iv: null,
      delta: null,
      gamma: null,
      vega: null,
      deltaEffect: null,
      gammaEffect: null,
      vegaEffect: null,
      gammaShare: null,
      gammaContribution: null,
      prevPrice: null,
      optionMove: null,
      underlyingMove: F > 0 && F0 > 0 ? (F - F0) / F0 : null,
      score: 0,
      reason: quality === 'ok' ? '' : qualityText(quality),
      checks: [],
      blockers: [],
      triggerText: null,
    }

    const qualityCheck = {
      key: 'quality',
      label: '报价质量',
      pass: quality === 'ok',
      value: qualityText(quality),
      threshold: '买卖价/价差/持仓/盘口正常',
    }
    if (quality !== 'ok') {
      return { ...out, status: 'watch', checks: [qualityCheck], blockers: [qualityText(quality)] }
    }
    if (!(F > 0) || !(F0 > 0)) {
      return { ...out, status: 'watch', reason: '标的昨结算缺失', blockers: ['标的昨结算缺失'] }
    }
    if (!(row.last > 0) || !Number.isFinite(row.changePct) || row.changePct <= -100) {
      return { ...out, status: 'watch', reason: '期权涨跌幅或最新价缺失', blockers: ['期权涨跌幅/最新价缺失'] }
    }
    const prevPrice = row.last / (1 + row.changePct / 100)
    if (!(prevPrice > 0)) return { ...out, status: 'watch', reason: '无法还原期权前收', blockers: ['无法还原期权前收'] }

    // 到期日为 0 时仍给一个极小 T，避免当天全部无法计算 IV。
    const T = Math.max(Number(dte) || 0, 0.25) / 365
    const ivPrev = impliedVolatility({
      price: prevPrice,
      F: F0,
      K: row.strike,
      T,
      r: cfg.riskFreeRate,
      type: row.side,
    })
    const ivNow = impliedVolatility({
      price: row.last,
      F,
      K: row.strike,
      T,
      r: cfg.riskFreeRate,
      type: row.side,
    })
    const gPrev = ivPrev == null ? null : black76({ F: F0, K: row.strike, T, r: cfg.riskFreeRate, sigma: ivPrev, type: row.side })
    const gNow = ivNow == null ? null : black76({ F, K: row.strike, T, r: cfg.riskFreeRate, sigma: ivNow, type: row.side })
    const dF = F - F0
    const dP = row.last - prevPrice
    const dIv = ivNow != null && ivPrev != null ? ivNow - ivPrev : null
    const deltaEffect = gPrev ? gPrev.delta * dF : null
    const gammaEffect = gPrev ? 0.5 * gPrev.gamma * dF * dF : null
    const vegaEffect = gPrev && dIv != null ? gPrev.vega * dIv : null
    const explained = [deltaEffect, gammaEffect, vegaEffect].filter((v) => Number.isFinite(v))
    const totalExplained = explained.reduce((sum, v) => sum + Math.abs(v), 0)
    const gammaShare = gammaEffect != null && totalExplained > 0 ? Math.abs(gammaEffect) / totalExplained : null
    const gammaContribution = gammaEffect != null && Math.abs(dP) > 0.01 ? Math.abs(gammaEffect) / Math.abs(dP) : null

    const underlyingMove = (F - F0) / F0
    const optionMove = dP / prevPrice
    const expectedUnderlying = row.side === 'P' ? -1 : 1
    const directionOk = dF * expectedUnderlying > 0 && dP > 0
    const underlyingOk = Math.abs(underlyingMove) >= cfg.minUnderlyingMove
    const optionOk = optionMove >= cfg.minOptionMove
    const gammaOk = gammaContribution >= cfg.minGammaContribution
    const modelOk = ivPrev != null && ivNow != null && gPrev != null
    const checks = [
      qualityCheck,
      { key: 'underlying', label: '标的移动', pass: underlyingOk, value: pct(underlyingMove), threshold: `≥ ${(cfg.minUnderlyingMove * 100).toFixed(1)}%` },
      { key: 'option', label: '期权涨幅', pass: optionOk, value: pct(optionMove), threshold: `≥ ${(cfg.minOptionMove * 100).toFixed(0)}%` },
      { key: 'direction', label: '方向一致', pass: directionOk, value: directionOk ? '是' : '否', threshold: '看涨随标的上涨 / 看跌随标的下跌' },
      { key: 'gamma', label: 'Gamma 贡献', pass: gammaOk, value: pct(gammaContribution), threshold: `≥ ${(cfg.minGammaContribution * 100).toFixed(0)}%` },
      { key: 'model', label: 'IV/Greeks', pass: modelOk, value: modelOk ? '可计算' : '不可计算', threshold: '可计算' },
    ]
    const blockers = checks.filter((c) => !c.pass).map((c) => `${c.label} ${c.value}（要求 ${c.threshold}）`)
    const candidate = blockers.length === 0
    const score =
      Math.min(2, Math.abs(underlyingMove) / Math.max(cfg.minUnderlyingMove * 4, 1e-6)) +
      Math.min(2, Math.min(optionMove, 3)) +
      (gammaContribution != null ? Math.min(2, Math.max(0, gammaContribution)) : 0)

    const result = {
      ...out,
      quality,
      iv: ivNow,
      delta: gNow?.delta ?? null,
      gamma: gNow?.gamma ?? null,
      vega: gNow?.vega ?? null,
      deltaEffect,
      gammaEffect,
      vegaEffect,
      gammaShare,
      gammaContribution,
      prevPrice,
      optionMove,
      underlyingMove,
      score,
      status: candidate ? 'candidate' : 'watch',
      checks,
      blockers,
      reason: candidate
        ? `${state.scope.displayName || state.scope.underlying} 临近到期 Gamma 重定价`
        : blockers[0] || '未满足条件',
    }
    result.triggerText = optionText(result)
    return result
  }

  async function tick({ underlying: providedUnderlying } = {}) {
    const at = now().getTime()
    state.at = at
    state.open = isLikelyOpen(now())
    state.alerts = []
    if (!state.open) {
      // 休市时没有新行情，直接返回上一轮结果；不请求新浪，也不写事件/快照。
      state.status = 'closed'
      state.error = null
      return body()
    }
    try {
      const [chain, underlying] = await Promise.all([
        fetchChain(),
        providedUnderlying !== undefined ? Promise.resolve(providedUnderlying) : fetchUnderlying(),
      ])
      if (!underlying) throw new Error(`标的 ${state.scope.underlying} 无行情`)
      const rows = []
      const selected = selectOptionContracts(chain || [], underlying?.last, 6)
      for (const raw of selected) {
        if (!raw || !raw.code || !raw.side || !(raw.strike > 0)) continue
        rows.push(evaluate(raw, underlying, at))
      }
      rows.sort((a, b) => (b.status === 'candidate') - (a.status === 'candidate') || b.score - a.score)
      state.rows = rows
      state.watch = rows.filter((r) => r.status === 'watch')
      state.candidates = rows.filter((r) => r.status === 'candidate')
      const emitted = []
      if (state.open) for (const row of state.candidates) {
        const prev = lastAlertAt.get(row.code)
        const prevPrice = Number(lastAlertPrice.get(row.code))
        const priceMoveSinceLast = prevPrice > 0 ? (row.last - prevPrice) / prevPrice : null
        // 固定时间到期不再单独重复通知；只有价格较上次触发价进一步上涨足够多才再次通知。
        const rearmByPrice = priceMoveSinceLast != null && priceMoveSinceLast >= cfg.rearmMove
        if (Number.isFinite(prev) && !rearmByPrice) continue
        const repeatMs = Number.isFinite(prev) ? at - prev : 0
        lastAlertAt.set(row.code, at)
        lastAlertPrice.set(row.code, row.last)
        const alert = {
          id: `${row.code}|option|${at}`,
          at,
          type: 'option',
          kind: 'option',
          code: row.code,
          name: `${state.scope.underlyingName || state.scope.displayName || ''} ${row.display || row.code}`.trim(),
          dir: row.underlyingMove >= 0 ? 'up' : 'down',
          side: row.side,
          level: Math.abs(row.optionMove) >= 0.5 ? 'major' : 'minor',
          price: row.last,
          pctFast: row.optionMove * 100,
          day: state.scope.expiry,
          text: optionText(row) + (rearmByPrice
            ? ` · 大幅变动再触发（较上次 ${pct(priceMoveSinceLast)}，距上次 ${Math.max(1, Math.round(repeatMs / 60000))} 分钟）`
            : ''),
          triggerReason: row.triggerText || row.reason,
          repeat: repeatMs > 0,
          repeatAfterMs: repeatMs || null,
          rearmByPrice,
          priceMoveSinceLast,
          underlyingMove: row.underlyingMove,
          optionMove: row.optionMove,
          iv: row.iv,
          gamma: row.gamma,
          gammaShare: row.gammaShare,
          gammaContribution: row.gammaContribution,
          dte: row.dte,
          nearExpiry: !!row.nearExpiry,
          quoteQuality: row.quality,
        }
        emitted.push(alert)
        appendEvent(eventsFile, {
          at,
          type: 'option',
          kind: 'option',
          code: row.code,
          name: alert.name,
          underlying: state.scope.underlying,
          expiry: row.expiry,
          side: row.side,
          dir: alert.dir,
          level: alert.level,
          price: row.last,
          pctFast: alert.pctFast,
          text: alert.text,
          iv: row.iv,
          gamma: row.gamma,
          dte: row.dte,
          nearExpiry: alert.nearExpiry,
          quoteQuality: row.quality,
          repeat: alert.repeat,
          repeatAfterMs: alert.repeatAfterMs,
          rearmByPrice: alert.rearmByPrice,
          priceMoveSinceLast: alert.priceMoveSinceLast,
          triggerReason: alert.triggerReason,
          gammaShare: row.gammaShare,
          gammaContribution: row.gammaContribution,
        })
      }
      if (emitted.length) persist()
      state.alerts = emitted
      if (emitted.length) {
        state.recent.push(...emitted)
        state.recent = state.recent.slice(-20)
      }
      state.error = null
      state.lastSuccessAt = at
      state.status = state.open ? (state.candidates.length ? 'running' : 'idle') : 'closed'
      return body()
    } catch (err) {
      state.error = String(err?.message || err)
      state.status = 'error'
      throw err
    }
  }

  function body() {
    return {
      ok: true,
      op: 'options',
      at: state.at,
      open: state.open,
      status: state.status,
      scope: state.scope,
      rows: state.rows,
      alerts: state.alerts,
      watch: state.watch,
      candidates: state.candidates,
      recent: state.recent.slice(-20),
      thresholds: state.thresholds,
      error: state.error,
      lastSuccessAt: state.lastSuccessAt,
      quoteNote: '新浪期权链不提供成交量；买量/卖量为盘口挂单量，不能当成交量。',
    }
  }

  function optionText(row) {
    const side = row.side === 'P' ? '看跌' : '看涨'
    const source = row.selection === 'oi' ? '持仓量档' : '近档'
    const underlyingName = state.scope.underlyingName || state.scope.displayName || ''
    const dir = row.underlyingMove >= 0 ? '上涨' : '下跌'
    const gamma = row.gammaContribution != null ? (row.gammaContribution * 100).toFixed(0) + '%' : '—'
    const iv = row.iv != null ? (row.iv * 100).toFixed(1) + '%' : '—'
    const prefix = row.status === 'candidate' ? '触发' : '观察'
    const expiryTag = row.nearExpiry ? '（末日期权）' : ''
    return `${underlyingName} ${side}期权${prefix}（${source}）${expiryTag}：标的${dir} ${pct(row.underlyingMove)}（阈值 ${(cfg.minUnderlyingMove * 100).toFixed(1)}%）· 期权 ${pct(row.optionMove)}（阈值 ${(cfg.minOptionMove * 100).toFixed(0)}%）· DTE ${row.dte} 天 · Gamma 贡献 ${gamma}（阈值 ${(cfg.minGammaContribution * 100).toFixed(0)}%）· IV ${iv}`
  }

  return { tick, state, body, scope: state.scope }
}
