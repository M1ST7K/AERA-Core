import { randomUUID } from 'node:crypto'
import type { WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { aggregateFacts, factAggregation, type MetricKey } from '@aera/metrics'
import { analyzeWorkspace, explainMetric } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { decodeImportBase64, encodeTable, isLegacyXls, parseCsv, parseXlsx } from './work-bytes'

/**
 * Media plan (feature 4, in the spirit of a «медиаплан»): a monthly plan per channel for
 * revenue, leads and ad spend. The template is built from the current slice (the channels the
 * workspace really has in the last two months), so a filled file maps back without guessing.
 * Import checks every row: a channel AERA does not know is reported as unmatched, never
 * silently merged into another channel. Plan-fact compares the plan with verified paid revenue,
 * new leads and ad spend for the month; unknown is null, never 0.
 */

export const MEDIA_PLAN_COLLECTION = 'media_plan'
const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/
const MAX_ROWS = 500

export const PLAN_METRICS = {
  revenue: 'verified_paid_revenue',
  leads: 'new_intents',
  spend: 'ad_spend',
} as const satisfies Record<string, MetricKey>
type PlanKey = keyof typeof PLAN_METRICS

export const TEMPLATE_HEADERS = ['Канал', 'Выручка, ₽', 'Заявки', 'Расходы на рекламу, ₽'] as const

export type MediaPlanRow = {
  channel: string
  revenueMinor: number | null
  leads: number | null
  spendMinor: number | null
}

export type UnmatchedRow = {
  line: number
  channel: string
  reason: 'UNKNOWN_CHANNEL' | 'DUPLICATE' | 'EMPTY_CHANNEL' | 'BAD_NUMBER'
}

export type MediaPlan = {
  period: string
  currency: string
  rows: MediaPlanRow[]
  unmatched: UnmatchedRow[]
  importedBy: string
  importedAt: string
}

/** First instant of a month in the workspace time zone (DST-safe enough for whole days). */
export function monthStart(period: string, timeZone: string): Date {
  const match = PERIOD.exec(period)
  if (!match) throw new Error('PERIOD_INVALID')
  const guess = Date.UTC(Number(match[1]), Number(match[2]) - 1, 1)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(guess))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'))
  return new Date(guess - (asUtc - guess))
}

export function nextPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number]
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

/** «1 234 567,89 ₽», «1234567.89», «—» → number | null; throws on garbage. */
export function parsePlanNumber(raw: string): number | null {
  const text = raw.replace(/[\s\u00a0\u202f₽$€]|руб\.?|rub/gi, '')
  if (!text || text === '-' || text === '—') return null
  const normalized = /^-?\d+(,\d+)$/.test(text) ? text.replace(',', '.') : text.replace(/,/g, '')
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) throw new Error('BAD_NUMBER')
  const value = Number(normalized)
  if (!Number.isFinite(value) || value < 0 || value > 1e13) throw new Error('BAD_NUMBER')
  return value
}

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ')

const HEADER_ALIASES: Record<'channel' | PlanKey, RegExp> = {
  channel: /^(канал|источник|channel|source|utm)/,
  revenue: /^(выручка|доход|revenue|продажи)/,
  leads: /^(заявки|лиды|обращения|leads|intents)/,
  spend: /^(расход|бюджет|затраты|spend|cost)/,
}

export function columnsOf(headers: readonly string[]) {
  const find = (re: RegExp) => headers.findIndex((h) => re.test(norm(h)))
  return {
    channel: find(HEADER_ALIASES.channel),
    revenue: find(HEADER_ALIASES.revenue),
    leads: find(HEADER_ALIASES.leads),
    spend: find(HEADER_ALIASES.spend),
  }
}

/** Matches parsed rows to the known channels of the current slice. */
export function matchPlanRows(
  table: { headers: string[]; rows: string[][] },
  knownChannels: readonly string[],
): { rows: MediaPlanRow[]; unmatched: UnmatchedRow[] } {
  const cols = columnsOf(table.headers)
  if (cols.channel < 0) throw new HttpError(422, 'PLAN_CHANNEL_COLUMN_MISSING', 'errors.validation')
  if (cols.revenue < 0 && cols.leads < 0 && cols.spend < 0)
    throw new HttpError(422, 'PLAN_VALUE_COLUMNS_MISSING', 'errors.validation')
  if (table.rows.length > MAX_ROWS)
    throw new HttpError(422, 'PLAN_TOO_MANY_ROWS', 'errors.validation')
  const known = new Map(knownChannels.map((ch) => [norm(ch), ch]))
  const seen = new Set<string>()
  const rows: MediaPlanRow[] = []
  const unmatched: UnmatchedRow[] = []
  table.rows.forEach((cells, index) => {
    const line = index + 2
    const rawChannel = (cells[cols.channel] ?? '').trim()
    if (/^(итого|всего|total)/i.test(rawChannel)) return
    if (!rawChannel) {
      if (cells.some((c) => c.trim()))
        unmatched.push({ line, channel: '', reason: 'EMPTY_CHANNEL' })
      return
    }
    const channel = known.get(norm(rawChannel))
    if (!channel) {
      unmatched.push({ line, channel: rawChannel.slice(0, 120), reason: 'UNKNOWN_CHANNEL' })
      return
    }
    if (seen.has(channel)) {
      unmatched.push({ line, channel, reason: 'DUPLICATE' })
      return
    }
    try {
      const at = (i: number) => (i < 0 ? null : parsePlanNumber(cells[i] ?? ''))
      const revenue = at(cols.revenue)
      const leads = at(cols.leads)
      const spend = at(cols.spend)
      seen.add(channel)
      rows.push({
        channel,
        revenueMinor: revenue === null ? null : Math.round(revenue * 100),
        leads: leads === null ? null : Math.round(leads),
        spendMinor: spend === null ? null : Math.round(spend * 100),
      })
    } catch {
      unmatched.push({ line, channel, reason: 'BAD_NUMBER' })
    }
  })
  return { rows, unmatched }
}

type Facts = Record<PlanKey, Map<string, number>> & {
  unknownAmounts: Record<PlanKey, number>
  available: Record<PlanKey, boolean>
}

/** Fact per channel for [from, to): one analysis, three drillable metrics. */
async function factsByChannel(
  repo: WorkspaceRepository,
  from: Date,
  to: Date,
  now: Date,
): Promise<Facts> {
  const span = to.getTime() - from.getTime()
  const analysis = await analyzeWorkspace(repo, {
    period: { from: from.toISOString(), to: to.toISOString() },
    comparison: { from: new Date(from.getTime() - span).toISOString(), to: from.toISOString() },
    now,
  })
  const out = {
    revenue: new Map<string, number>(),
    leads: new Map<string, number>(),
    spend: new Map<string, number>(),
    unknownAmounts: { revenue: 0, leads: 0, spend: 0 },
    available: { revenue: false, leads: false, spend: false },
  } as Facts
  for (const key of Object.keys(PLAN_METRICS) as PlanKey[]) {
    const metric = PLAN_METRICS[key]
    const aggregation = factAggregation(metric)
    const explained = explainMetric(metric, analysis.current, analysis.input)
    if (!aggregation || explained.total === null) continue
    out.available[key] = true
    const groups = new Map<string, typeof explained.facts>()
    for (const fact of explained.facts) {
      if (fact.amountMinor === null && aggregation !== 'count') out.unknownAmounts[key] += 1
      const channel = fact.channel ?? 'unattributed'
      groups.set(channel, [...(groups.get(channel) ?? []), fact])
    }
    for (const [channel, facts] of groups) out[key].set(channel, aggregateFacts(facts, aggregation))
  }
  return out
}

async function knownChannels(
  repo: WorkspaceRepository,
  period: string,
  timeZone: string,
  now: Date,
) {
  const from = monthStart(previousPeriod(period), timeZone)
  const end = monthStart(nextPeriod(period), timeZone)
  const to = new Date(Math.min(end.getTime(), now.getTime()))
  if (to.getTime() <= from.getTime()) return []
  const facts = await factsByChannel(repo, from, to, now)
  const set = new Set<string>()
  for (const key of Object.keys(PLAN_METRICS) as PlanKey[])
    for (const ch of facts[key].keys()) set.add(ch)
  set.delete('unattributed')
  return [...set].sort((a, b) => a.localeCompare(b, 'ru'))
}

function parseStored(doc: Record<string, unknown>): MediaPlan | null {
  if (typeof doc['period'] !== 'string' || !Array.isArray(doc['rows'])) return null
  return doc as unknown as MediaPlan
}

const pct = (fact: number | null, plan: number | null) =>
  fact === null || plan === null || plan === 0 ? null : Math.round((fact / plan) * 1000) / 10

type Access = (
  c: Context<Env>,
  permission?: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

function periodParam(value: string | undefined, now: Date): string {
  if (value === undefined) return now.toISOString().slice(0, 7)
  if (!PERIOD.test(value))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { period: 'INVALID' })
  return value
}

export function registerMediaPlanRoutes(app: Hono<Env>, deps: { access: Access; now: () => Date }) {
  const base = '/workspaces/:workspaceId/media-plan'

  app.get(`${base}/template`, async (c) => {
    const { repo } = await deps.access(c, 'analytics.read')
    const at = deps.now()
    const workspace = await repo.getWorkspace()
    const period = periodParam(c.req.query('period'), at)
    const format = c.req.query('format') === 'csv' ? 'csv' : 'xlsx'
    const stored = parseStored(
      (await repo.getWorkspaceDocument(MEDIA_PLAN_COLLECTION, period))?.doc ?? {},
    )
    const channels = await knownChannels(repo, period, workspace.timezone, at)
    const planned = new Map((stored?.rows ?? []).map((r) => [r.channel, r]))
    const major = (minor: number | null | undefined) => (minor == null ? '' : String(minor / 100))
    const rows = channels.map((channel) => {
      const p = planned.get(channel)
      return [
        channel,
        major(p?.revenueMinor),
        p?.leads == null ? '' : String(p.leads),
        major(p?.spendMinor),
      ]
    })
    const file = encodeTable(format, [...TEMPLATE_HEADERS], rows)
    c.header('Content-Type', file.contentType)
    c.header(
      'Content-Disposition',
      `attachment; filename="aera-media-plan-${period}.${file.extension}"`,
    )
    c.header('Cache-Control', 'no-store, private')
    return c.body(new Uint8Array(file.bytes))
  })

  app.post(`${base}/import`, async (c) => {
    const { repo } = await deps.access(c, 'analytics.views.manage')
    const at = deps.now()
    const body = await jsonObject(c)
    const workspace = await repo.getWorkspace()
    const period = periodParam(typeof body['period'] === 'string' ? body['period'] : undefined, at)
    let bytes: Buffer
    try {
      bytes = decodeImportBase64(body['file'])
    } catch {
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { file: 'INVALID' })
    }
    if (isLegacyXls(bytes)) throw new HttpError(422, 'PLAN_XLS_UNSUPPORTED', 'errors.validation')
    let table: { headers: string[]; rows: string[][] }
    try {
      table =
        body['format'] === 'csv' ? parseCsv(new TextDecoder().decode(bytes)) : parseXlsx(bytes)
    } catch {
      throw new HttpError(422, 'PLAN_FILE_UNREADABLE', 'errors.validation')
    }
    const channels = await knownChannels(repo, period, workspace.timezone, at)
    const { rows, unmatched } = matchPlanRows(table, channels)
    const dryRun = body['dryRun'] === true
    if (!dryRun && rows.length > 0) {
      const plan: MediaPlan = {
        period,
        currency: workspace.baseCurrency,
        rows,
        unmatched,
        importedBy: c.get('userId'),
        importedAt: at.toISOString(),
      }
      await repo.putWorkspaceDocument({
        workspaceId: repo.workspaceId,
        collection: MEDIA_PLAN_COLLECTION,
        id: period,
        doc: plan as unknown as Record<string, unknown>,
        createdAt: at.toISOString(),
        updatedAt: at.toISOString(),
      })
      await repo.appendAudit({
        id: `audit_${randomUUID()}`,
        actorId: c.get('userId'),
        action: 'sales_plan_imported',
        targetType: 'media_plan',
        targetId: period,
        at: at.toISOString(),
        details: { rows: rows.length, unmatched: unmatched.length },
      })
    }
    return c.json({
      period,
      saved: !dryRun && rows.length > 0,
      rows,
      unmatched,
      knownChannels: channels,
    })
  })

  app.get(`${base}/report`, async (c) => {
    const { repo } = await deps.access(c, 'analytics.read')
    const at = deps.now()
    const workspace = await repo.getWorkspace()
    const period = periodParam(c.req.query('period'), at)
    const plan = parseStored(
      (await repo.getWorkspaceDocument(MEDIA_PLAN_COLLECTION, period))?.doc ?? {},
    )
    const from = monthStart(period, workspace.timezone)
    const end = monthStart(nextPeriod(period), workspace.timezone)
    const to = new Date(Math.min(end.getTime(), at.getTime()))
    const facts = to.getTime() > from.getTime() ? await factsByChannel(repo, from, to, at) : null
    const elapsed = Math.max(
      0,
      Math.min(1, (to.getTime() - from.getTime()) / (end.getTime() - from.getTime())),
    )
    const channels = new Set<string>([
      ...(plan?.rows.map((r) => r.channel) ?? []),
      ...(facts
        ? (Object.keys(PLAN_METRICS) as PlanKey[]).flatMap((k) => [...facts[k].keys()])
        : []),
    ])
    const planOf = (row: MediaPlanRow | undefined, key: PlanKey) =>
      row
        ? key === 'revenue'
          ? row.revenueMinor
          : key === 'leads'
            ? row.leads
            : row.spendMinor
        : null
    const factOf = (channel: string, key: PlanKey) =>
      facts && facts.available[key] ? (facts[key].get(channel) ?? 0) : null
    const byChannel = new Map((plan?.rows ?? []).map((r) => [r.channel, r]))
    const lines = [...channels]
      .sort((a, b) => a.localeCompare(b, 'ru'))
      .map((channel) => {
        const row = byChannel.get(channel)
        const metrics = Object.fromEntries(
          (Object.keys(PLAN_METRICS) as PlanKey[]).map((key) => {
            const planValue = planOf(row, key)
            const factValue = factOf(channel, key)
            return [
              key,
              {
                plan: planValue,
                fact: factValue,
                delta: planValue === null || factValue === null ? null : factValue - planValue,
                percent: pct(factValue, planValue),
                // Pace: where the month will land if the current rate holds.
                forecast:
                  factValue === null || elapsed === 0 ? null : Math.round(factValue / elapsed),
              },
            ]
          }),
        )
        return { channel, planned: Boolean(row), metrics }
      })
    const total = (key: PlanKey, field: 'plan' | 'fact') => {
      const values = lines.map(
        (l) => (l.metrics[key] as { plan: number | null; fact: number | null })[field],
      )
      return values.every((v) => v === null)
        ? null
        : values.reduce<number>((s, v) => s + (v ?? 0), 0)
    }
    const totals = Object.fromEntries(
      (Object.keys(PLAN_METRICS) as PlanKey[]).map((key) => {
        const planValue = total(key, 'plan')
        const factValue = total(key, 'fact')
        return [key, { plan: planValue, fact: factValue, percent: pct(factValue, planValue) }]
      }),
    )
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      period,
      currency: workspace.baseCurrency,
      from: from.toISOString(),
      to: to.toISOString(),
      monthElapsedPercent: Math.round(elapsed * 1000) / 10,
      hasPlan: Boolean(plan),
      importedAt: plan?.importedAt ?? null,
      lines,
      totals,
      unmatched: plan?.unmatched ?? [],
      // Channels with a fact but no plan line: the plan does not cover them.
      unplannedChannels: lines.filter((l) => !l.planned).map((l) => l.channel),
      unknownAmounts: facts?.unknownAmounts ?? null,
      factAvailable: facts?.available ?? { revenue: false, leads: false, spend: false },
    })
  })

  app.delete(`${base}/:period`, async (c) => {
    const { repo } = await deps.access(c, 'analytics.views.manage')
    const period = periodParam(c.req.param('period'), deps.now())
    if (!(await repo.deleteWorkspaceDocument(MEDIA_PLAN_COLLECTION, period)))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.body(null, 204)
  })
}
