import type {
  CrmFunnelDto,
  CrmFunnelHistoryOrigin,
  CrmFunnelLimitation,
  CrmFunnelSignalDto,
} from '@aera/contracts/crm-funnel'
import type { CrmStore } from '@aera/db'
import type { CrmAuditEvent, CrmDeal, CrmJsonValue, CrmStage } from '@aera/domain'

const PAGE = 100
const AUDIT_REF_CHUNK = 80
const SIGNAL_MIN_SAMPLE = 10
const SIGNAL_DROP = 0.1
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

type StageRef = { pipelineId: string; stageId: string }
type Transition = {
  id: string
  dealId: string
  at: string
  before: StageRef
  after: StageRef
  origin: Exclude<CrmFunnelHistoryOrigin, 'none' | 'mixed'>
}

type SignalResult = { signal: CrmFunnelSignalDto | null; comparable: boolean }

export async function buildCrmFunnel(
  store: CrmStore,
  workspaceId: string,
  options: { now: Date; days: number; pipelineId?: string; baseCurrency: string },
): Promise<CrmFunnelDto> {
  const generatedAt = options.now.toISOString()
  const limitations = new Set<CrmFunnelLimitation>()
  const pipelines = (await store.listPipelines(workspaceId))
    .filter((pipeline) => pipeline.archivedAt === null)
    .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id))
  const selected = options.pipelineId
    ? pipelines.find((pipeline) => pipeline.id === options.pipelineId)
    : (pipelines.find((pipeline) => pipeline.isDefault) ?? pipelines[0])

  if (!selected) {
    limitations.add('NO_PIPELINES')
    return {
      generatedAt,
      pipelineId: null,
      pipelines: [],
      currency: options.baseCurrency,
      stages: [],
      channels: [],
      historyCoverage: 0,
      historyOrigin: 'none',
      limitations: [...limitations],
      signal: null,
    }
  }

  const stages = (await store.listStages(workspaceId, selected.id)).sort(
    (left, right) => left.position - right.position || left.id.localeCompare(right.id),
  )
  if (stages.length === 0) limitations.add('NO_STAGES')

  const deals = await listDeals(store, workspaceId, selected.id)
  const audits = await listDealAudits(store, workspaceId, deals)
  const transitions = audits
    .flatMap(stageTransition)
    .filter(
      (item) => item.after.pipelineId === selected.id || item.before.pipelineId === selected.id,
    )
  const byDeal = new Map<string, Transition[]>()
  for (const transition of transitions) {
    const list = byDeal.get(transition.dealId) ?? []
    list.push(transition)
    byDeal.set(transition.dealId, list)
  }
  for (const list of byDeal.values())
    list.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))

  const dealsWithHistory = deals.filter((deal) => (byDeal.get(deal.id)?.length ?? 0) > 0).length
  const historyCoverage = deals.length === 0 ? 0 : dealsWithHistory / deals.length
  if (deals.length > 0 && historyCoverage < 1) limitations.add('OBSERVED_HISTORY_INCOMPLETE')

  const origins = new Set(transitions.map((transition) => transition.origin))
  const historyOrigin: CrmFunnelHistoryOrigin =
    origins.size === 0 ? 'none' : origins.size === 1 ? [...origins][0]! : 'mixed'
  const hasIntegrationObservation = transitions.some(
    (transition) => transition.origin === 'sync_observation',
  )
  if (
    hasIntegrationObservation &&
    !transitions.some((transition) => transition.origin === 'provider_history')
  )
    limitations.add('PROVIDER_HISTORY_UNAVAILABLE')

  const currencies = new Set(
    deals.filter((deal) => deal.amountMinor !== null).map((deal) => deal.currency),
  )
  const mixedCurrency = currencies.size > 1
  if (mixedCurrency) limitations.add('MIXED_CURRENCY')
  const currency = mixedCurrency
    ? null
    : currencies.size === 1
      ? [...currencies][0]!
      : options.baseCurrency

  const durations = durationSamples(byDeal, selected.id)
  const stageDtos = stages.map((stage, index) => {
    const rows = deals.filter((deal) => deal.stageId === stage.id)
    const amounts = rows.flatMap((deal) => (deal.amountMinor === null ? [] : [deal.amountMinor]))
    const previous = stages[index - 1]
    const conversion = previous ? pairRate(transitions, selected.id, previous.id, stage.id) : null
    const samples = durations.get(stage.id) ?? []
    return {
      id: stage.id,
      name: stage.name,
      position: stage.position,
      kind: stage.kind,
      count: rows.length,
      amountMinor:
        !mixedCurrency && rows.length > 0 && amounts.length === rows.length
          ? amounts.reduce((sum, value) => sum + value, 0)
          : null,
      amountKnown: amounts.length,
      conversionFromPrevious: conversion?.rate ?? null,
      conversionSample: conversion?.sample ?? 0,
      averageTimeHours: samples.length ? average(samples) / HOUR_MS : null,
      medianTimeHours: samples.length ? median(samples) / HOUR_MS : null,
      durationSamples: samples.length,
    }
  })

  const channels = channelRows(deals, mixedCurrency)
  if (deals.length > 0 && channels.every((channel) => channel.key === null))
    limitations.add('CHANNEL_UNAVAILABLE')

  const signalResult = conversionDropSignal(
    transitions,
    stages,
    selected.id,
    options.now,
    options.days,
  )
  if (stages.length > 1 && !signalResult.comparable) limitations.add('BASELINE_UNAVAILABLE')

  return {
    generatedAt,
    pipelineId: selected.id,
    pipelines: pipelines.map((pipeline) => ({
      id: pipeline.id,
      name: pipeline.name,
      position: pipeline.position,
      isDefault: pipeline.isDefault,
    })),
    currency,
    stages: stageDtos,
    channels,
    historyCoverage,
    historyOrigin,
    limitations: [...limitations],
    signal: signalResult.signal,
  }
}

async function listDeals(store: CrmStore, workspaceId: string, pipelineId: string): Promise<CrmDeal[]> {
  const rows: CrmDeal[] = []
  let cursor: string | undefined
  do {
    const page = await store.listRecords(workspaceId, 'deal', {
      pipelineId,
      deleted: 'exclude',
      sort: 'updatedAt',
      direction: 'desc',
      limit: PAGE,
      ...(cursor ? { cursor } : {}),
    })
    for (const item of page.items) if (item.objectType === 'deal') rows.push(item)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return rows
}

async function listDealAudits(
  store: CrmStore,
  workspaceId: string,
  deals: readonly CrmDeal[],
): Promise<CrmAuditEvent[]> {
  const events = new Map<string, CrmAuditEvent>()
  for (let offset = 0; offset < deals.length; offset += AUDIT_REF_CHUNK) {
    const refs = deals
      .slice(offset, offset + AUDIT_REF_CHUNK)
      .map((deal) => ({ objectType: 'deal', objectId: deal.id }))
    let cursor: string | undefined
    do {
      const page = await store.listAudit(workspaceId, {
        refs,
        limit: PAGE,
        ...(cursor ? { cursor } : {}),
      })
      for (const event of page.items) events.set(event.id, event)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  }
  return [...events.values()]
}

function stageTransition(event: CrmAuditEvent): Transition[] {
  if (event.objectType !== 'deal') return []
  if (event.action !== 'stage_changed' && event.action !== 'records.stage') return []
  const before = stageRef(event.before)
  const after = stageRef(event.after)
  if (
    !before ||
    !after ||
    (before.stageId === after.stageId && before.pipelineId === after.pipelineId)
  )
    return []
  return [
    {
      id: event.id,
      dealId: event.objectId,
      at: event.at,
      before,
      after,
      origin: historyOrigin(event),
    },
  ]
}

function stageRef(value: Record<string, CrmJsonValue> | null): StageRef | null {
  if (!value) return null
  const pipelineId = value.pipelineId
  const stageId = value.stageId
  return typeof pipelineId === 'string' && typeof stageId === 'string'
    ? { pipelineId, stageId }
    : null
}

function historyOrigin(event: CrmAuditEvent): Transition['origin'] {
  if (event.correlationId && /^provider[-_]history:/i.test(event.correlationId))
    return 'provider_history'
  return event.origin === 'integration' ? 'sync_observation' : 'native_change'
}

function durationSamples(byDeal: ReadonlyMap<string, Transition[]>, pipelineId: string) {
  const result = new Map<string, number[]>()
  for (const transitions of byDeal.values()) {
    for (let index = 1; index < transitions.length; index += 1) {
      const entered = transitions[index - 1]!
      const exited = transitions[index]!
      if (
        entered.after.pipelineId !== pipelineId ||
        exited.before.pipelineId !== pipelineId ||
        entered.after.stageId !== exited.before.stageId
      )
        continue
      const elapsed = Date.parse(exited.at) - Date.parse(entered.at)
      if (!Number.isFinite(elapsed) || elapsed <= 0) continue
      const list = result.get(exited.before.stageId) ?? []
      list.push(elapsed)
      result.set(exited.before.stageId, list)
    }
  }
  return result
}

function pairRate(
  transitions: readonly Transition[],
  pipelineId: string,
  fromStageId: string,
  toStageId: string,
  window?: { from: number; to: number },
) {
  const exited = new Set<string>()
  const advanced = new Set<string>()
  for (const transition of transitions) {
    const at = Date.parse(transition.at)
    if (window && (at < window.from || at >= window.to)) continue
    if (
      transition.before.pipelineId !== pipelineId ||
      transition.before.stageId !== fromStageId
    )
      continue
    exited.add(transition.dealId)
    if (
      transition.after.pipelineId === pipelineId &&
      transition.after.stageId === toStageId
    )
      advanced.add(transition.dealId)
  }
  return exited.size === 0 ? null : { rate: advanced.size / exited.size, sample: exited.size }
}

function conversionDropSignal(
  transitions: readonly Transition[],
  stages: readonly CrmStage[],
  pipelineId: string,
  now: Date,
  days: number,
): SignalResult {
  const to = now.getTime()
  const from = to - days * DAY_MS
  const baselineFrom = from - days * DAY_MS
  const candidates: CrmFunnelSignalDto[] = []
  let comparable = false
  for (let index = 1; index < stages.length; index += 1) {
    const previous = stages[index - 1]!
    const current = stages[index]!
    const active = pairRate(transitions, pipelineId, previous.id, current.id, { from, to })
    const baseline = pairRate(transitions, pipelineId, previous.id, current.id, {
      from: baselineFrom,
      to: from,
    })
    if (
      !active ||
      !baseline ||
      active.sample < SIGNAL_MIN_SAMPLE ||
      baseline.sample < SIGNAL_MIN_SAMPLE
    )
      continue
    comparable = true
    const delta = active.rate - baseline.rate
    if (delta > -SIGNAL_DROP) continue
    candidates.push({
      type: 'conversion_drop',
      severity: delta <= -0.2 ? 'critical' : 'warning',
      fromStageId: previous.id,
      toStageId: current.id,
      currentRate: active.rate,
      baselineRate: baseline.rate,
      delta,
      currentSample: active.sample,
      baselineSample: baseline.sample,
    })
  }
  return {
    signal: candidates.sort((left, right) => left.delta - right.delta)[0] ?? null,
    comparable,
  }
}

function channelRows(deals: readonly CrmDeal[], mixedCurrency: boolean) {
  const groups = new Map<string, { key: string | null; label: string; deals: CrmDeal[] }>()
  for (const deal of deals) {
    const key = channelOf(deal)
    const mapKey = key?.toLocaleLowerCase() ?? '__unknown__'
    const group = groups.get(mapKey) ?? { key, label: key ?? '', deals: [] }
    group.deals.push(deal)
    groups.set(mapKey, group)
  }
  return [...groups.values()]
    .map((group) => {
      const amounts = group.deals.flatMap((deal) =>
        deal.amountMinor === null ? [] : [deal.amountMinor],
      )
      return {
        key: group.key,
        label: group.label,
        count: group.deals.length,
        amountMinor:
          !mixedCurrency && group.deals.length > 0 && amounts.length === group.deals.length
            ? amounts.reduce((sum, value) => sum + value, 0)
            : null,
        amountKnown: amounts.length,
      }
    })
    .sort(
      (left, right) => right.count - left.count || (left.key ?? '').localeCompare(right.key ?? ''),
    )
}

function channelOf(deal: CrmDeal): string | null {
  for (const key of ['channel', 'utm_source', 'utmSource', 'source']) {
    const value = deal.properties[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed && trimmed.length <= 120) return trimmed
    }
  }
  return null
}

const average = (values: readonly number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
