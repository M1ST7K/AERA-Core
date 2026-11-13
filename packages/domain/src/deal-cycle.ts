import type { CanonicalRecord, FunnelStageTransition } from './records'

/**
 * KPI «цикл сделки» (#364): how long deals take from one chosen stage to another, from the stage
 * history only. A sync rewrite (`updatedAt`) is never a stage time. A deal that has not reached
 * the end stage is not counted; no sample means null, never 0.
 */

export type DealCycleRule = {
  pipelineId: string
  /** null = from the deal's creation. */
  fromStageId: string | null
  /**
   * null = until the deal is won (as before). A stage id, or a closing outcome from the won/lost
   * stages: `@won`, `@lost`, `@closed` (won or lost).
   */
  toStageId: string | null
}

export const DEAL_CYCLE_OUTCOME_ENDS = ['@won', '@lost', '@closed'] as const
export type DealCycleOutcomeEnd = (typeof DEAL_CYCLE_OUTCOME_ENDS)[number]
const isOutcomeEnd = (value: unknown): value is DealCycleOutcomeEnd =>
  typeof value === 'string' && (DEAL_CYCLE_OUTCOME_ENDS as readonly string[]).includes(value)
const WON_STATES = new Set(['completed'])
const LOST_STATES = new Set(['lost', 'cancelled'])

export type DealCyclePolicy = { version: 1; rules: DealCycleRule[] }

/** No rules: creation → won in every pipeline. */
export const DEFAULT_DEAL_CYCLE_POLICY: DealCyclePolicy = { version: 1, rules: [] }
export const DEAL_CYCLE_RULE_LIMIT = 100

const ID = /^[A-Za-z0-9_.:-]{1,120}$/

export function parseDealCyclePolicy(value: unknown): DealCyclePolicy | null {
  const body =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  if (!body) return null
  const raw = body['rules'] ?? []
  if (!Array.isArray(raw) || raw.length > DEAL_CYCLE_RULE_LIMIT) return null
  const rules: DealCycleRule[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const rule = item && typeof item === 'object' ? (item as Record<string, unknown>) : null
    const pipelineId = rule?.['pipelineId']
    const from = rule?.['fromStageId'] ?? null
    const to = rule?.['toStageId'] ?? null
    if (typeof pipelineId !== 'string' || !ID.test(pipelineId)) return null
    if (from !== null && (typeof from !== 'string' || !ID.test(from))) return null
    if (to !== null && !isOutcomeEnd(to) && (typeof to !== 'string' || !ID.test(to))) return null
    if (from !== null && from === to) return null
    if (seen.has(pipelineId)) return null
    seen.add(pipelineId)
    rules.push({ pipelineId, fromStageId: from, toStageId: to })
  }
  return { version: 1, rules }
}

export type CycleEvidence = 'provider' | 'observed' | 'created'

type Point = { at: number; evidence: CycleEvidence }

const history = (record: CanonicalRecord): FunnelStageTransition[] =>
  [...(record.attributes.stageHistory ?? [])]
    .filter((item) => Number.isFinite(Date.parse(item.observedAt)))
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))

function firstEntry(
  record: CanonicalRecord,
  pipelineId: string,
  stageId: string,
  after: number,
): Point | null {
  for (const item of history(record)) {
    const at = Date.parse(item.observedAt)
    if (item.pipelineId === pipelineId && item.stageId === stageId && at >= after)
      return { at, evidence: item.evidence }
  }
  return null
}

/** Whether the deal is closed with the outcome the rule ends on. */
function closedWith(record: CanonicalRecord, end: DealCycleOutcomeEnd | null): boolean {
  const state = record.state ?? ''
  if (end === null || end === '@won') return WON_STATES.has(state)
  if (end === '@lost') return LOST_STATES.has(state)
  return WON_STATES.has(state) || LOST_STATES.has(state)
}

/** When the deal was closed: its entry into the stage it is in now, if the provider reported it. */
function closedAt(record: CanonicalRecord, end: DealCycleOutcomeEnd | null): Point | null {
  if (!closedWith(record, end)) return null
  const stage = record.attributes.funnelStage
  if (!stage) return null
  const entries = history(record)
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]!
    if (item.pipelineId !== stage.pipelineId || item.stageId !== stage.stageId) break
    if (index === 0 || entries[index - 1]!.stageId !== stage.stageId)
      return { at: Date.parse(item.observedAt), evidence: item.evidence }
  }
  return null
}

export type DealCycleSample = {
  recordId: string
  connectionId: string
  pipelineId: string
  channel: string | null
  ownerId: string | null
  startedAt: string
  endedAt: string
  days: number
  /** Either end was only observed by AERA, so the real time may differ. */
  approximate: boolean
}

export function dealCycleSamples(input: {
  records: readonly CanonicalRecord[]
  policy: DealCyclePolicy
  channelOf?: (recordId: string) => string | null
}): { samples: DealCycleSample[]; withoutDates: number } {
  const samples: DealCycleSample[] = []
  let withoutDates = 0
  for (const record of input.records) {
    if (record.deleted || record.canonicalType !== 'opportunity') continue
    const stage = record.attributes.funnelStage
    if (!stage) continue
    const rule = input.policy.rules.find((item) => item.pipelineId === stage.pipelineId) ?? {
      pipelineId: stage.pipelineId,
      fromStageId: null,
      toStageId: null,
    }
    const created = Date.parse(record.occurredAt)
    const start: Point | null =
      rule.fromStageId === null
        ? Number.isFinite(created)
          ? { at: created, evidence: 'created' }
          : null
        : firstEntry(record, stage.pipelineId, rule.fromStageId, Number.NEGATIVE_INFINITY)
    if (!start) continue
    const outcomeEnd = rule.toStageId === null || isOutcomeEnd(rule.toStageId)
    const reachedEnd = outcomeEnd
      ? closedWith(record, rule.toStageId as DealCycleOutcomeEnd | null)
      : history(record).some(
          (item) => item.pipelineId === stage.pipelineId && item.stageId === rule.toStageId,
        ) || stage.stageId === rule.toStageId
    if (!reachedEnd) continue
    const end = outcomeEnd
      ? closedAt(record, rule.toStageId as DealCycleOutcomeEnd | null)
      : firstEntry(record, stage.pipelineId, rule.toStageId!, start.at)
    if (!end || end.at < start.at) {
      // Reached the end stage, but with no dated transition: it cannot be measured.
      withoutDates += 1
      continue
    }
    samples.push({
      recordId: record.id,
      connectionId: record.connectionId,
      pipelineId: stage.pipelineId,
      channel: input.channelOf?.(record.id) ?? null,
      ownerId: record.relations.staff?.providerEntityId ?? null,
      startedAt: new Date(start.at).toISOString(),
      endedAt: new Date(end.at).toISOString(),
      days: (end.at - start.at) / 86_400_000,
      approximate: start.evidence === 'observed' || end.evidence === 'observed',
    })
  }
  return { samples, withoutDates }
}

export type DealCycleStat = {
  deals: number
  /** Days, one decimal; null without deals. */
  medianDays: number | null
  averageDays: number | null
  approximate: boolean
}

const round1 = (value: number) => Math.round(value * 10) / 10

export function dealCycleStat(samples: readonly DealCycleSample[]): DealCycleStat {
  if (samples.length === 0)
    return { deals: 0, medianDays: null, averageDays: null, approximate: false }
  const days = samples.map((sample) => sample.days).sort((a, b) => a - b)
  const mid = Math.floor(days.length / 2)
  const median = days.length % 2 ? days[mid]! : (days[mid - 1]! + days[mid]!) / 2
  return {
    deals: samples.length,
    medianDays: round1(median),
    averageDays: round1(days.reduce((sum, value) => sum + value, 0) / days.length),
    approximate: samples.some((sample) => sample.approximate),
  }
}

export type DealCycleRow = DealCycleStat & { key: string | null }

export type DealCycleReport = {
  period: { from: string; to: string }
  comparison: { from: string; to: string }
  current: DealCycleStat
  previous: DealCycleStat
  /** null key = unattributed channel / no owner. */
  byChannel: DealCycleRow[]
  byOwner: DealCycleRow[]
  /** Deals that reached the end stage without a dated transition. */
  withoutDates: number
}

/** Deals count in the period their cycle ended in. */
export function computeDealCycle(input: {
  records: readonly CanonicalRecord[]
  policy: DealCyclePolicy
  channelOf?: (recordId: string) => string | null
  now: Date
  days: number
}): DealCycleReport {
  const to = input.now.getTime()
  const span = input.days * 86_400_000
  const from = to - span
  const before = from - span
  const { samples, withoutDates } = dealCycleSamples(input)
  const within = (lo: number, hi: number) =>
    samples.filter((sample) => {
      const at = Date.parse(sample.endedAt)
      return at > lo && at <= hi
    })
  const current = within(from, to)
  const group = (pick: (sample: DealCycleSample) => string | null): DealCycleRow[] => {
    const groups = new Map<string | null, DealCycleSample[]>()
    for (const sample of current)
      groups.set(pick(sample), [...(groups.get(pick(sample)) ?? []), sample])
    return [...groups]
      .map(([key, items]) => ({ key, ...dealCycleStat(items) }))
      .sort(
        (a, b) =>
          b.deals - a.deals ||
          Number(a.key === null) - Number(b.key === null) ||
          String(a.key).localeCompare(String(b.key)),
      )
  }
  const iso = (value: number) => new Date(value).toISOString()
  return {
    period: { from: iso(from), to: iso(to) },
    comparison: { from: iso(before), to: iso(from) },
    current: dealCycleStat(current),
    previous: dealCycleStat(within(before, from)),
    byChannel: group((sample) => sample.channel),
    byOwner: group((sample) => sample.ownerId),
    withoutDates,
  }
}
