/**
 * 行情雷达 · 宿主入口（趋势策略版）
 *
 * 做四件事：
 *   1. 注册 /futures-radar/api
 *   2. op=trend：把 61 个品种的实时快照喂给趋势运行时，产出 trigger/confirm/stop/tp 提醒
 *   3. op=options：多品种最近期权临期 Gamma 异动（MVP，独立于趋势状态机）
 *   4. op=health / op=catalog：状态与品种目录
 *
 * 旧的「30 秒量价爆发」逻辑已整体移除（引擎/扫描器/基线/回放脚本）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sectorOf } from './sectors.js'
import { decodeGb18030, parseSnapshotText } from './snapshot.js'
import { openJournal, defaultJournalPath } from './journal.js'
import { createTrendRuntime } from './trend-runtime.js'
import { createOptionsRuntime, isLikelyOpen, loadRecent } from './options-runtime.js'
import {
  fetchOptionChain,
  fetchNearestOptionUnderlying,
} from './options-sources.js'
import { optionExpiryDate, shanghaiDate } from './options-model.js'
import { readLatestSnapshot, recordOptionSnapshot, snapshotDir } from './options-snapshots.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROUTE = '/futures-radar/api'
const SINA_REFERER = 'https://finance.sina.com.cn/'
const SINA_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36'
const SNAPSHOT_TTL_MS = 2000
const BATCH = 45
const MAX_CODES = 120
const CODE_RE = /^[A-Z]{1,3}(0|\d{3,4})$/

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export const inject = ['webServer']

export function apply(ctx) {
  let catalog = []
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(HERE, 'data', 'catalog.json'), 'utf8'))
  } catch (err) {
    ctx.logger?.warn?.(`futures-radar: 合约目录读取失败 ${String(err)}`)
  }
  const catalogByCode = new Map(catalog.map((c) => [c.code, c]))
  let optionsCatalog = []
  try {
    optionsCatalog = JSON.parse(fs.readFileSync(path.join(HERE, 'data', 'options-catalog.json'), 'utf8'))
  } catch (err) {
    ctx.logger?.warn?.(`futures-radar: 期权目录读取失败 ${String(err)}`)
  }

  const journal = openJournal(defaultJournalPath())
  const optionsDir = path.join(path.dirname(journal.file), 'options')
  const optionsErrorFile = path.join(optionsDir, 'errors.jsonl')
  const optionsEventsFile = path.join(optionsDir, 'events.jsonl')
  const optionsViewFile = path.join(optionsDir, 'current-view.json')
  const snapCache = new Map()
  let trendRuntime = null
  let trendRuntimeKey = ''
  const optionsRuntimes = new Map()
  const optionsMetaCache = new Map()
  let lastOptionsSnapshotAt = 0
  let lastOptionsSnapshot = null
  let lastOptionsViewSavedAt = 0
  let restoredOptionsViewCache = null
  let restoredOptionsViewTried = false

  const logOptionsError = (event) => {
    try {
      fs.mkdirSync(optionsDir, { recursive: true })
      fs.appendFileSync(optionsErrorFile, JSON.stringify({ at: Date.now(), ...event }) + '\n')
    } catch {
      /* 日志写失败不影响接口 */
    }
  }

  /** 休市/重载后的恢复点：只保存页面需要的只读快照，不保存弹窗 alerts。 */
  const saveOptionsView = (body) => {
    try {
      const savedAt = Date.now()
      if (!(body?.rows?.length) || (!body.alerts?.length && savedAt - lastOptionsViewSavedAt < 10000)) return
      const { alerts, ...rest } = body
      fs.mkdirSync(optionsDir, { recursive: true })
      const tmp = `${optionsViewFile}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({ ...rest, alerts: [], savedAt }))
      fs.renameSync(tmp, optionsViewFile)
      lastOptionsViewSavedAt = savedAt
    } catch {
      /* 恢复快照写失败不影响实时扫描 */
    }
  }

  const loadOptionsView = () => {
    try {
      const data = JSON.parse(fs.readFileSync(optionsViewFile, 'utf8'))
      if (!data || !Array.isArray(data.rows) || !data.rows.length) return null
      return {
        ...data,
        ok: true,
        open: false,
        status: 'closed',
        alerts: [],
        errors: [],
        error: null,
        restored: true,
      }
    } catch {
      return null
    }
  }

  const SNAPSHOT_QUALITY_TEXT = {
    ok: '报价正常',
    missing: '买卖价缺失',
    invalid: '买卖价倒挂',
    stale: '报价过期',
    wide: '买卖价差过大',
    illiquid: '持仓量不足',
    thin: '盘口深度不足',
  }

  const viewFromSnapshot = (snap) => {
    if (!snap || !Array.isArray(snap.rows) || !snap.rows.length) return null
    const scopes = []
    const byProduct = new Map()
    const rows = snap.rows.map((x) => {
      const product = x.p || x.u || ''
      if (product && !byProduct.has(product)) {
        const scope = {
          product,
          underlyingName: x.n || product,
          displayName: x.n || product,
          underlying: String(x.u || '').toLowerCase(),
          expiry: x.x || null,
          exerciseStyle: 'american',
        }
        byProduct.set(product, scope)
        scopes.push(scope)
      }
      const f = Number(x.f)
      const f0 = Number(x.f0)
      const status = x.st || 'watch'
      return {
        code: x.c,
        product,
        display: x.c,
        name: x.c,
        underlyingName: x.n,
        side: x.s,
        strike: x.k,
        expiry: x.x || null,
        dte: x.dte,
        nearExpiry: Number.isFinite(Number(x.dte)) && Number(x.dte) >= 0 && Number(x.dte) <= 5,
        bid: x.b,
        ask: x.a,
        bidSize: x.bs,
        askSize: x.as,
        last: x.l,
        openInterest: x.oi,
        changePct: x.cp,
        quality: x.q,
        qualityText: SNAPSHOT_QUALITY_TEXT[x.q] || '报价异常',
        selection: x.sel,
        underlying: {
          code: String(x.u || '').toUpperCase(),
          last: Number.isFinite(f) ? f : null,
          prevSettle: Number.isFinite(f0) ? f0 : null,
          changePct: Number.isFinite(f) && Number.isFinite(f0) && f0 > 0 ? (f - f0) / f0 : null,
        },
        gamma: x.g,
        gammaContribution: x.gc,
        iv: x.iv,
        optionMove: x.om,
        underlyingMove: x.um,
        status,
        reason: '历史快照恢复（原未触发原因未保存）',
        blockers: status === 'candidate' ? [] : ['历史快照（原因未保存）'],
        checks: [],
        triggerText: status === 'candidate' ? '历史快照恢复（原触发文案未保存）' : null,
      }
    })
    const recent = []
    for (const scope of scopes) {
      if (!scope.underlying) continue
      recent.push(...loadRecent(optionsEventsFile, scope.underlying))
    }
    recent.sort((a, b) => (a.at || 0) - (b.at || 0))
    return {
      ok: true,
      op: 'options',
      at: snap.at,
      open: false,
      status: 'closed',
      scopes,
      rows,
      alerts: [],
      watch: rows.filter((r) => r.status === 'watch'),
      candidates: rows.filter((r) => r.status === 'candidate'),
      recent: recent.slice(-20),
      thresholds: null,
      errors: [],
      error: null,
      lastSuccessAt: snap.at,
      snapshot: { file: snap.file, date: snap.date, at: snap.at, rows: snap.rows.length },
      restored: true,
      restoredFrom: 'snapshot',
    }
  }

  const upstream = async (url) => {
    const res = await fetch(url, {
      headers: { Referer: SINA_REFERER, 'User-Agent': SINA_UA },
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    })
    if (!res.ok) throw new Error(`上游 ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }

  const fetchJson = async (url, options = {}) => {
    const res = await fetch(url, {
      headers: {
        Referer: options.referer || SINA_REFERER,
        'User-Agent': SINA_UA,
      },
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    })
    if (!res.ok) throw new Error(`上游 ${res.status}`)
    return await res.json()
  }

  const fetchText = async (url) => {
    const res = await fetch(url, {
      headers: { Referer: SINA_REFERER, 'User-Agent': SINA_UA },
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    })
    if (!res.ok) throw new Error(`上游 ${res.status}`)
    return decodeGb18030(Buffer.from(await res.arrayBuffer()))
  }

  /** 新浪快照：解析交给 snapshot.js */
  const fetchSnapshots = async (codes) => {
    const key = codes.join(',')
    const hit = snapCache.get(key)
    if (hit && Date.now() - hit.at < SNAPSHOT_TTL_MS) return hit.rows

    const batches = []
    for (let i = 0; i < codes.length; i += BATCH) batches.push(codes.slice(i, i + BATCH))
    const rows = []
    await Promise.all(
      batches.map(async (batch) => {
        const url = `https://hq.sinajs.cn/list=${batch.map((c) => `nf_${c}`).join(',')}`
        const text = decodeGb18030(await upstream(url))
        const receivedAt = Date.now()
        rows.push(...parseSnapshotText(text, receivedAt))
      }),
    )
    snapCache.set(key, { at: Date.now(), rows })
    return rows
  }

  const resolveOptionsMeta = async (cfg) => {
    const cached = optionsMetaCache.get(cfg.product)
    if (cached && cached.expiry && cached.expiry >= shanghaiDate()) return cached
    const underlying = await fetchNearestOptionUnderlying({
      sinaProduct: cfg.sinaProduct,
      exchange: cfg.exchange,
      fetchText,
    })
    const expiryRule = cfg.expiryRule || (
      cfg.exchange === 'dce' ? 'dce-regular'
        : cfg.exchange === 'czce' ? 'czce-standard'
          : cfg.exchange === 'shfe' ? 'shfe-standard'
            : cfg.exchange === 'gfex' ? 'gfex'
              : 'dce-regular'
    )
    const meta = {
      ...cfg,
      underlying,
      underlyingCode: underlying.toUpperCase(),
      expiry: optionExpiryDate(underlying, expiryRule),
    }
    if (!meta.expiry) throw new Error(`无法计算 ${underlying} 的到期日`)
    optionsMetaCache.set(cfg.product, meta)
    return meta
  }

  const getOptionsRuntime = (meta) => {
    const key = `${meta.product}:${meta.underlying}`
    let runtime = optionsRuntimes.get(key)
    if (runtime) return runtime
    runtime = createOptionsRuntime({
      meta,
      fetchChain: () => fetchOptionChain({
        product: meta.sinaProduct,
        exchange: meta.exchange,
        underlying: meta.underlying,
        fetchJson,
      }),
      fetchUnderlying: async () => {
        const rows = await fetchSnapshots([meta.underlyingCode])
        const row = rows.find((item) => item.code === meta.underlyingCode)
        if (!row) throw new Error(`标的 ${meta.underlyingCode} 无行情`)
        return row
      },
      stateFile: path.join(optionsDir, `state-${meta.product}.json`),
      eventsFile: optionsEventsFile,
      logger: ctx.logger,
    })
    optionsRuntimes.set(key, runtime)
    return runtime
  }

  const respond = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    })
    res.end(text)
  }

  const handle = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const op = url.searchParams.get('op') || 'health'
    try {
      if (op === 'health') {
        respond(res, 200, {
          ok: true,
          op,
          version: VERSION,
          catalog: catalog.length,
          liquid: catalog.filter((c) => c.liquid !== false).length,
          options: optionsCatalog.length,
          journal: journal.file,
          trend: trendRuntime ? {
            date: trendRuntime.state.lastDate,
            positions: (trendRuntime.state.manual || []).length,
            tasks: (trendRuntime.state.tasks || []).length,
            strategies: trendRuntime.state.strategies,
            error: trendRuntime.state.lastError,
            barSources: trendRuntime.barSourceSummary(5),
            replacedBars: (trendRuntime.state.replacedBars || []).slice(-20),
            calendar: trendRuntime.calendarStatus(),
          } : null,
          optionRuntimes: Array.from(optionsRuntimes.values()).map((runtime) => ({
            scope: runtime.scope,
            status: runtime.state.status,
            at: runtime.state.at,
            error: runtime.state.error,
            candidates: runtime.state.candidates?.length || 0,
          })),
          optionSnapshots: lastOptionsSnapshot,
        })
        return
      }

      if (op === 'catalog') {
        respond(res, 200, {
          ok: true,
          op,
          items: catalog.map((c) => ({
            code: c.code,
            name: c.name,
            label: c.label || c.name,
            exchange: c.exchange,
            exchangeLabel: c.exchangeLabel,
            liquid: c.liquid !== false,
            aliases: Array.isArray(c.aliases) ? c.aliases : [],
          })),
        })
        return
      }

      if (op === 'options') {
        // 休市时直接复用上一轮结果，绝不请求新浪、不做品种页面发现。
        // 否则 30 秒轮询仍会拉 15 个品种的页面/期权链，网络波动时会弹出 timeout。
        if (!isLikelyOpen(new Date())) {
          const bodies = await Promise.all(Array.from(optionsRuntimes.values()).map(async (runtime) => {
            try {
              return await runtime.tick()
            } catch {
              return null
            }
          }))
          const good = bodies.filter(Boolean)
          if (!good.length) {
            let restored = loadOptionsView()
            if (!restored) {
              if (!restoredOptionsViewTried) {
                restoredOptionsViewTried = true
                restoredOptionsViewCache = viewFromSnapshot(await readLatestSnapshot(optionsDir))
              }
              restored = restoredOptionsViewCache
            }
            if (restored) {
              respond(res, 200, restored)
              return
            }
          }
          respond(res, 200, {
            ok: true,
            op: 'options',
            at: good.length ? Math.max(...good.map((item) => Number(item.at) || 0)) : Date.now(),
            open: false,
            status: 'closed',
            scopes: good.map((item) => item.scope),
            rows: good.flatMap((item) => item.rows || []),
            alerts: [],
            watch: good.flatMap((item) => item.watch || []),
            candidates: good.flatMap((item) => item.candidates || []),
            recent: good.flatMap((item) => item.recent || []).sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-20),
            thresholds: good[0]?.thresholds || null,
            errors: [],
            error: null,
            lastSuccessAt: Math.max(0, ...good.map((item) => Number(item.lastSuccessAt) || 0)),
            quoteNote: '新浪期权链不提供成交量；买量/卖量为盘口挂单量，不能当成交量。',
            snapshot: lastOptionsSnapshot,
          })
          return
        }
        const requestedProducts = new Set(
          String(url.searchParams.get('product') || '')
            .split(',')
            .map((value) => value.trim().toLowerCase())
            .filter(Boolean),
        )
        const targets = optionsCatalog
          .filter((item) => !requestedProducts.size || requestedProducts.has(item.product))
          .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
        if (!targets.length) {
          respond(res, 404, { ok: false, op, error: '没有匹配的期权品种' })
          return
        }
        const resolved = await Promise.all(targets.map(async (cfg) => {
          try {
            return { cfg, meta: await resolveOptionsMeta(cfg) }
          } catch (err) {
            const message = String(err?.message || err)
            logOptionsError({ stage: 'resolve', product: cfg.product, error: message })
            return { cfg, error: message }
          }
        }))

        // 所有品种的目标标的合并成一次快照请求，避免每品种各拉一次。
        const snapshotByCode = new Map()
        try {
          const codes = Array.from(new Set(
            resolved.filter((item) => item.meta).map((item) => item.meta.underlyingCode),
          ))
          if (codes.length) {
            const rows = await fetchSnapshots(codes)
            for (const row of rows) snapshotByCode.set(row.code, row)
          }
        } catch {
          // 快照批量失败时让各 runtime 自己再试，保留部分品种可用的可能。
        }

        const results = await Promise.all(resolved.map(async ({ cfg, meta, error }) => {
          const scope = {
            product: cfg.product,
            underlyingName: meta?.underlyingName || cfg.underlyingName || null,
            displayName: cfg.displayName,
            underlying: meta?.underlying || null,
            expiry: meta?.expiry || null,
            exerciseStyle: meta?.exerciseStyle || 'american',
          }
          if (error || !meta) {
            return { ok: false, scope, error: error || '期权元数据解析失败', rows: [], alerts: [], watch: [], candidates: [] }
          }
          try {
            const body = await getOptionsRuntime(meta).tick({
              underlying: snapshotByCode.get(meta.underlyingCode),
            })
            return body
          } catch (err) {
            const message = String(err?.message || err)
            logOptionsError({ stage: 'scan', product: cfg.product, underlying: meta.underlying, error: message })
            return { ok: false, scope, error: message, rows: [], alerts: [], watch: [], candidates: [] }
          }
        }))

        const good = results.filter((item) => item && item.ok)
        const failed = results.filter((item) => !item || !item.ok)
        const body = {
          ok: good.length > 0,
          op: 'options',
          at: Math.max(0, ...good.map((item) => Number(item.at) || 0)),
          open: good.some((item) => item.open),
          status: !good.length ? 'error' : failed.length ? 'partial' : (good.some((item) => item.status === 'running') ? 'running' : (good.some((item) => item.status === 'idle') ? 'idle' : 'closed')),
          scopes: good.map((item) => item.scope),
          rows: good.flatMap((item) => item.rows || []),
          alerts: good.flatMap((item) => item.alerts || []),
          watch: good.flatMap((item) => item.watch || []),
          candidates: good.flatMap((item) => item.candidates || []),
          recent: good.flatMap((item) => item.recent || []).sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-20),
          thresholds: good[0]?.thresholds || null,
          errors: failed.map((item) => ({
            product: item?.scope?.product || null,
            displayName: item?.scope?.displayName || null,
            error: item?.error || '期权扫描失败',
          })),
          error: failed.length ? failed.map((item) => `${item?.scope?.displayName || item?.scope?.product || '期权'}: ${item?.error || '扫描失败'}`).join('; ') : null,
          lastSuccessAt: Math.max(0, ...good.map((item) => Number(item.lastSuccessAt) || 0)),
          quoteNote: '新浪期权链不提供成交量；买量/卖量为盘口挂单量，不能当成交量。',
        }
        const recordEnabled = url.searchParams.get('record') !== '0'
        if (recordEnabled && body.open && body.rows.length && body.at - lastOptionsSnapshotAt >= 4500) {
          const snap = recordOptionSnapshot({
            dir: snapshotDir(optionsDir),
            at: body.at,
            open: body.open,
            rows: body.rows,
          })
          if (snap) {
            lastOptionsSnapshotAt = body.at
            lastOptionsSnapshot = snap
          }
        }
        body.snapshot = lastOptionsSnapshot
        if (recordEnabled && body.open && body.rows.length) saveOptionsView(body)
        respond(res, good.length ? 200 : 502, body)
        return
      }

      if (op === 'trend') {
        const raw = String(url.searchParams.get('codes') || '')
        let codes = raw
          ? raw.split(',').map((c) => c.trim().toUpperCase()).filter((c) => CODE_RE.test(c))
          : catalog.filter((c) => c.liquid !== false).map((c) => c.code)
        const exclude = new Set(
          String(url.searchParams.get('exclude') || '')
            .split(',')
            .map((c) => c.trim().toUpperCase())
            .filter((c) => CODE_RE.test(c)),
        )
        if (exclude.size) codes = codes.filter((c) => !exclude.has(c))
        codes = codes.slice(0, MAX_CODES)

        const key = codes.join(',')
        if (!trendRuntime || trendRuntimeKey !== key) {
          trendRuntime = createTrendRuntime({
            codes,
            catalogByCode,
            sectorOf,
            fetchSnapshots,
            journal,
            logger: ctx.logger,
          })
          trendRuntimeKey = key
        }
        const equityRaw = url.searchParams.get('equity')
        const equity = equityRaw == null ? undefined : (Number(equityRaw) || 0)
        const riskPct = Number(url.searchParams.get('risk') || 0) || undefined
        const profile = url.searchParams.get('profile') || undefined
        const strategies = url.searchParams.get('strategies') || undefined
        const manualAction = url.searchParams.get('manual')
        if (url.searchParams.get('reset') === '1') {
          const result = trendRuntime.resetStart()
          respond(res, result.ok ? 200 : 400, result)
          return
        }
        if (manualAction === 'skip') {
          const result = trendRuntime.manualSkip({
            code: url.searchParams.get('code') || '',
            day: url.searchParams.get('day') || '',
          })
          respond(res, result.ok ? 200 : 400, result)
          return
        }
        if (manualAction === 'open') {
          const result = trendRuntime.manualOpen({
            code: url.searchParams.get('code') || '',
            name: url.searchParams.get('name') || '',
            dir: Number(url.searchParams.get('dir')),
            entryPrice: Number(url.searchParams.get('entryPrice')),
            stop: Number(url.searchParams.get('stop')),
            lots: Number(url.searchParams.get('lots')),
            equity,
            profile,
            strategy: url.searchParams.get('strategy') || 'breakout',
          })
          respond(res, result.ok ? 200 : 400, result)
          return
        }
        if (manualAction === 'close') {
          const result = trendRuntime.manualClose({
            id: url.searchParams.get('id') || '',
            exitPrice: Number(url.searchParams.get('exitPrice')),
          })
          respond(res, result.ok ? 200 : 400, result)
          return
        }
        const body = await trendRuntime.tick({ equity, riskPct, profile, strategies })
        respond(res, 200, body)
        return
      }

      respond(res, 404, { ok: false, op, error: `未知 op: ${op}` })
    } catch (err) {
      ctx.logger?.warn?.(`futures-radar: ${op} 失败 ${String(err)}`)
      if (op === 'options') logOptionsError({ stage: 'route', error: String(err?.message || err) })
      respond(res, 500, { ok: false, op, error: String(err?.message || err) })
    }
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: (req, res) => {
        handle(req, res).catch((err) => {
          ctx.logger?.warn?.(`futures-radar: 处理失败 ${String(err)}`)
          try {
            respond(res, 500, { ok: false, error: String(err?.message || err) })
          } catch {
            /* 已结束 */
          }
        })
      },
    }),
  )

  ctx.logger?.info?.(`futures-radar ${VERSION}: 趋势策略 · ${catalog.length} 个合约 · 期权 ${optionsCatalog.length} 个`)
}
