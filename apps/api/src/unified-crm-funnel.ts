import type {
  CrmFunnelDto,
  CrmFunnelHistoryOrigin,
  CrmFunnelLimitation,
  CrmFunnelPipelineDto,
  CrmFunnelSignalDto,
  CrmFunnelStageDto,
} from '@aera/contracts/crm-funnel'
import type { CrmStore } from '@aera/db'
import type {
  CanonicalRecord,
  Connection,
  FunnelStageEvidence,
  FunnelStageTransition,
  MappingProfile,
  OutcomeState,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { buildCrmFunnel as buildNativeCrmFunnel } from './crm-funnel'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const SIGNAL_MIN_SAMPLE = 10
const SIGNAL_DROP = 0.1
const PROVIDER_PREFIX = 'provider:'
const NATIVE_PREFIX = 'native:'

type ProviderPipeline = {
  selector: string
  connection: Connection
  pipelineId: string
  name: string
  position: number
  isDefault: boolean
  stages: Array<{ id: string; name: string; position: number | null; state: OutcomeState | null }>
}

type ProviderTransition = {
  recordId: string
  from: FunnelStageTransition
  to: FunnelStageTransition
}

type BuildOptions = {
  now: Date
  days: number
  baseCurrency: string
  pipelineId?: string
}

/**
 * One read authority for both AERA native CRM and connected provider CRM stage evidence.
 * The semantic dashboard funnel remains a separate provider-neutral KPI projection.
 */
export async function buildUnifiedCrmFunnel(
  crm: CrmStore,
  repo: WorkspaceRepository,
  workspaceId: string,
  options: BuildOptions,
): Promise<CrmFunnelDto> {
  const [connections, records, native] = await Promise.all([
    repo.listConnections(),
    repo.listRecords(),
    buildNativeCrmFunnel(crm, workspaceId, {
      now: options.now,
      days: options.days,
      baseCurrency: options.baseCurrency,
    }),
  ])

  const active = connections.filter((connection) => connection.health.status !== 'disconnected')
  const providerPipelines = await discoverProviderPipelines(repo, active, records)
  const providerDtos = providerPipelines.map(providerPipelineDto)
  const nativeDtos = native.pipelines.map((pipeline) => ({
    ...pipeline,
    id: `${NATIVE_PREFIX}${pipeline.id}`,
    nativeId: pipeline.id,
    source: 'native' as const,
    connectionId: null,
    providerKey: null,
    sourceLabel: 'AERA CRM',
  }))
  const pipelines = [...providerDtos, ...nativeDtos].map((pipeline, position) => ({
    ...pipeline,
    position,
    isDefault: false,
  }))

  const requested = options.pipelineId
  const selected = requested ?? providerDtos[0]?.id ?? nativeDtos.find((item) => item.isDefault)?.id ?? nativeDtos[0]?.id
  if (!selected) return { ...native, pipelineId: null, pipelines: [] }

  const selectedIndex = pipelines.findIndex((pipeline) => pipeline.id === selected)
  const withDefault = pipelines.map((pipeline, index) => ({ ...pipeline, isDefault: index === selectedIndex }))

  if (selected.startsWith(PROVIDER_PREFIX)) {
    const provider = providerPipelines.find((item) => item.selector === selected)
    if (!provider) return notFoundProjection(options.now, withDefault)
    return buildProviderProjection(provider, records, options, withDefault)
  }

  const nativeId = selected.startsWith(NATIVE_PREFIX) ? selected.slice(NATIVE_PREFIX.length) : selected
  const nativeProjection = await buildNativeCrmFunnel(crm, workspaceId, {
    now: options.now,
    days: options.days,
    baseCurrency: options.baseCurrency,
    pipelineId: nativeId,
  })
  if (nativeProjection.pipelineId !== nativeId) return notFoundProjection(options.now, withDefault)
  return {
    ...nativeProjection,
    pipelineId: `${NATIVE_PREFIX}${nativeId}`,
    pipelines: withDefault,
  }
}

export function crmPipelineSelector(source: 'provider' | 'native', connectionId: string | null, pipelineId: string) {
  return source === 'native' ? `${NATIVE_PREFIX}${pipelineId}` : `${PROVIDER_PREFIX}${connectionId}:${pipelineId}`
}

async function discoverProviderPipelines(
  repo: WorkspaceRepository,
  connections: readonly Connection[],
  records: readonly CanonicalRecord[],
): Promise<ProviderPipeline[]> {
  const result: ProviderPipeline[] = []
  const outcomeRecords = records.filter(
    (record) =>
      !record.deleted &&
      (record.canonicalType === 'opportunity' || record.canonicalType === 'booking' || record.canonicalType === 'order') &&
      record.attributes.funnelStage,
  )
  for (const connection of connections) {
    const rows = outcomeRecords.filter((record) => record.connectionId === connection.id)
    const catalog = pipelineCatalog(connection)
    const observedPipelineIds = new Set(rows.map((record) => record.attributes.funnelStage!.pipelineId))
    for (const pipeline of catalog) observedPipelineIds.add(pipeline.id)
    if (observedPipelineIds.size === 0) continue
    const mapping = await repo.getMapping(connection.id)
    let index = 0
    for (const pipelineId of observedPipelineIds) {
      const catalogPipeline = catalog.find((item) => item.id === pipelineId)
      const evidence = rows.filter((record) => record.attributes.funnelStage!.pipelineId === pipelineId)
      const stages = providerStages(pipelineId, catalogPipeline?.stages ?? [], evidence, mapping, connection)
      result.push({
        selector: crmPipelineSelector('provider', connection.id, pipelineId),
        connection,
        pipelineId,
        name: catalogPipeline?.name ?? evidence[0]?.attributes.funnelStage?.pipelineName ?? pipelineId,
        position: catalogPipeline?.position ?? index,
        isDefault: result.length === 0,
        stages,
      })
      index += 1
    }
  }
  return result.sort(
    (left, right) =>
      left.connection.position - right.connection.position ||
      left.position - right.position ||
      left.selector.localeCompare(right.selector),
  )
}

function providerPipelineDto(pipeline: ProviderPipeline): CrmFunnelPipelineDto {
  return {
    id: pipeline.selector,
    nativeId: pipeline.pipelineId,
    name: pipeline.name,
    position: pipeline.position,
    isDefault: pipeline.isDefault,
    source: 'provider',
    connectionId: pipeline.connection.id,
    providerKey: pipeline.connection.providerKey,
    sourceLabel: pipeline.connection.displayName,
  }
}

function buildProviderProjection(
  pipeline: ProviderPipeline,
  records: readonly CanonicalRecord[],
  options: BuildOptions,
  pipelines: CrmFunnelPipelineDto[],
): CrmFunnelDto {
  const rows = records.filter(
    (record) =>
      !record.deleted &&
      record.connectionId === pipeline.connection.id &&
      record.attributes.funnelStage?.pipelineId === pipeline.pipelineId,
  )
  const limitations = new Set<CrmFunnelLimitation>()
  if (pipeline.stages.length === 0) limitations.add('NO_STAGES')
  if (pipeline.stages.some((stage) => stage.position === null)) limitations.add('STAGE_ORDER_UNAVAILABLE')

  const transitions = providerTransitions(rows, pipeline.pipelineId)
  const transitionRecords = new Set(transitions.map((transition) => transition.recordId))
  const historyCoverage = rows.length === 0 ? 0 : transitionRecords.size / rows.length
  if (rows.length > 0 && historyCoverage < 1) limitations.add('OBSERVED_HISTORY_INCOMPLETE')
  const historyOrigin = providerHistoryOrigin(rows)
  if (historyOrigin === 'sync_observation' || historyOrigin === 'mixed')
    limitations.add('PROVIDER_HISTORY_UNAVAILABLE')

  const rowCurrencies = new Set(
    rows.flatMap((record) => {
      const money = record.attributes.expectedValue ?? record.attributes.amount
      return money ? [money.currency] : []
    }),
  )
  const mixedCurrency = rowCurrencies.size > 1
  if (mixedCurrency) limitations.add('MIXED_CURRENCY')
  const currency = mixedCurrency
    ? null
    : rowCurrencies.size === 1
      ? [...rowCurrencies][0]!
      : options.baseCurrency

  const ordered = [...pipeline.stages].sort(
    (left, right) =>
      (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
      left.id.localeCompare(right.id),
  )
  const stages: CrmFunnelStageDto[] = ordered.map((stage, index) => {
    const current = rows.filter((record) => record.attributes.funnelStage?.stageId === stage.id)
    const amounts = current.flatMap((record) => {
      const money = record.attributes.expectedValue ?? record.attributes.amount
      return money ? [money.amountMinor] : []
    })
    const previous = ordered[index - 1]
    const conversion = previous ? observedPairRate(rows, pipeline.pipelineId, previous.id, stage.id) : null
    const durations = stageDurations(rows, pipeline.pipelineId, stage.id)
    return {
      id: stage.id,
      name: stage.name,
      position: index,
      kind: stageKind(stage.state),
      count: current.length,
      amountMinor:
        !mixedCurrency && current.length > 0 && amounts.length === current.length
          ? amounts.reduce((sum, value) => sum + value, 0)
          : null,
      amountKnown: amounts.length,
      conversionFromPrevious: conversion?.rate ?? null,
      conversionSample: conversion?.sample ?? 0,
      averageTimeHours: durations.length ? average(durations) / HOUR_MS : null,
      medianTimeHours: durations.length ? median(durations) / HOUR_MS : null,
      durationSamples: durations.length,
    }
  })

  const channels = providerChannels(rows, mixedCurrency)
  if (rows.length > 0 && channels.every((channel) => channel.key === null)) limitations.add('CHANNEL_UNAVAILABLE')
  const signal = providerSignal(rows, ordered, pipeline.pipelineId, options.now, options.days)
  if (ordered.length > 1 && !signal.comparable) limitations.add('BASELINE_UNAVAILABLE')

  return {
    generatedAt: options.now.toISOString(),
    pipelineId: pipeline.selector,
    pipelines,
    currency,
    stages,
    channels,
    historyCoverage,
    historyOrigin,
    limitations: [...limitations],
    signal: signal.signal,
  }
}

function providerStages(
  pipelineId: string,
  catalog: Array<{ id: string; name: string; position: number; state: OutcomeState | null }>,
  records: readonly CanonicalRecord[],
  mapping: MappingProfile | undefined,
  connection: Connection,
): ProviderPipeline['stages'] {
  const result = new Map<string, ProviderPipeline['stages'][number]>()
  for (const stage of catalog) result.set(stage.id, stage)
  for (const record of records) {
    for (const stage of [record.attributes.funnelStage, ...(record.attributes.stageHistory ?? [])]) {
      if (!stage || stage.pipelineId !== pipelineId) continue
      const current = result.get(stage.stageId)
      result.set(stage.stageId, {
        id: stage.stageId,
        name: current?.name ?? stage.stageName ?? stage.stageId,
        position: current?.position ?? stage.order ?? null,
        state: current?.state ?? mappedStageState(mapping, connection, pipelineId, stage.stageId),
      })
    }
  }
  return [...result.values()]
}

function mappedStageState(
  mapping: MappingProfile | undefined,
  connection: Connection,
  pipelineId: string,
  stageId: string,
): OutcomeState | null {
  const map = mapping?.statusMaps.opportunity
  if (!map) return null
  const keys = [
    `${pipelineId}:${stageId}`,
    `C${pipelineId}:${stageId}`,
    stageId,
  ]
  for (const key of keys) if (map[key]) return map[key]!
  return null
}

function pipelineCatalog(connection: Connection) {
  const raw = connection.config?.['pipelineCatalog']
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry, pipelineIndex) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const item = entry as Record<string, unknown>
    const id = typeof item['id'] === 'string' ? item['id'] : null
    if (!id) return []
    const stages = Array.isArray(item['stages'])
      ? item['stages'].flatMap((stageEntry, stageIndex) => {
          if (!stageEntry || typeof stageEntry !== 'object' || Array.isArray(stageEntry)) return []
          const stage = stageEntry as Record<string, unknown>
          const stageId = typeof stage['id'] === 'string' ? stage['id'] : null
          if (!stageId) return []
          const state = typeof stage['state'] === 'string' ? (stage['state'] as OutcomeState) : null
          return [{
            id: stageId,
            name: typeof stage['name'] === 'string' ? stage['name'] : stageId,
            position: typeof stage['order'] === 'number' ? stage['order'] : stageIndex,
            state,
          }]
        })
      : []
    return [{
      id,
      name: typeof item['name'] === 'string' ? item['name'] : id,
      position: typeof item['order'] === 'number' ? item['order'] : pipelineIndex,
      stages,
    }]
  })
}

function providerTransitions(records: readonly CanonicalRecord[], pipelineId: string): ProviderTransition[] {
  return records.flatMap((record) => {
    const history = record.attributes.stageHistory ?? []
    const result: ProviderTransition[] = []
    for (let index = 1; index < history.length; index += 1) {
      const from = history[index - 1]!
      const to = history[index]!
      if (from.pipelineId !== pipelineId || to.pipelineId !== pipelineId) continue
      if (from.stageId === to.stageId) continue
      result.push({ recordId: record.id, from, to })
    }
    return result
  })
}

function observedPairRate(
  records: readonly CanonicalRecord[],
  pipelineId: string,
  fromStageId: string,
  toStageId: string,
  window?: { from: number; to: number },
) {
  const exits = new Set<string>()
  const advances = new Set<string>()
  for (const transition of providerTransitions(records, pipelineId)) {
    const at = Date.parse(transition.to.observedAt)
    if (window && (at < window.from || at >= window.to)) continue
    if (transition.from.stageId !== fromStageId) continue
    exits.add(transition.recordId)
    if (transition.to.stageId === toStageId) advances.add(transition.recordId)
  }
  return exits.size === 0 ? null : { rate: advances.size / exits.size, sample: exits.size }
}

function stageDurations(records: readonly CanonicalRecord[], pipelineId: string, stageId: string) {
  return providerTransitions(records, pipelineId).flatMap((transition) => {
    if (transition.from.stageId !== stageId) return []
    const elapsed = Date.parse(transition.to.observedAt) - Date.parse(transition.from.observedAt)
    return Number.isFinite(elapsed) && elapsed > 0 ? [elapsed] : []
  })
}

function providerHistoryOrigin(records: readonly CanonicalRecord[]): CrmFunnelHistoryOrigin {
  const evidence = new Set(
    records.flatMap((record) => (record.attributes.stageHistory ?? []).slice(1).map((stage) => stage.evidence)),
  )
  if (evidence.size === 0) return 'none'
  if (evidence.size > 1) return 'mixed'
  return evidence.has('provider') ? 'provider_history' : 'sync_observation'
}

function providerChannels(records: readonly CanonicalRecord[], mixedCurrency: boolean) {
  const groups = new Map<string, CanonicalRecord[]>()
  for (const record of records) {
    const key = record.attributes.utm?.source?.trim() || ''
    const group = groups.get(key) ?? []
    group.push(record)
    groups.set(key, group)
  }
  return [...groups.entries()].map(([key, group]) => {
    const amounts = group.flatMap((record) => {
      const money = record.attributes.expectedValue ?? record.attributes.amount
      return money ? [money.amountMinor] : []
    })
    return {
      key: key || null,
      label: key,
      count: group.length,
      amountMinor:
        !mixedCurrency && group.length > 0 && amounts.length === group.length
          ? amounts.reduce((sum, value) => sum + value, 0)
          : null,
      amountKnown: amounts.length,
    }
  }).sort((left, right) => right.count - left.count || (left.key ?? '').localeCompare(right.key ?? ''))
}

function providerSignal(
  records: readonly CanonicalRecord[],
  stages: ProviderPipeline['stages'],
  pipelineId: string,
  now: Date,
  days: number,
): { signal: CrmFunnelSignalDto | null; comparable: boolean } {
  const to = now.getTime()
  const from = to - days * DAY_MS
  const baselineFrom = from - days * DAY_MS
  let comparable = false
  const candidates: CrmFunnelSignalDto[] = []
  for (let index = 1; index < stages.length; index += 1) {
    const previous = stages[index - 1]!
    const current = stages[index]!
    const active = observedPairRate(records, pipelineId, previous.id, current.id, { from, to })
    const baseline = observedPairRate(records, pipelineId, previous.id, current.id, { from: baselineFrom, to: from })
    if (!active || !baseline || active.sample < SIGNAL_MIN_SAMPLE || baseline.sample < SIGNAL_MIN_SAMPLE) continue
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
  return { signal: candidates.sort((left, right) => left.delta - right.delta)[0] ?? null, comparable }
}

function stageKind(state: OutcomeState | null): 'open' | 'won' | 'lost' {
  if (state === 'completed') return 'won'
  if (state === 'lost' || state === 'cancelled') return 'lost'
  return 'open'
}

function notFoundProjection(now: Date, pipelines: CrmFunnelPipelineDto[]): CrmFunnelDto {
  return {
    generatedAt: now.toISOString(),
    pipelineId: null,
    pipelines,
    currency: null,
    stages: [],
    channels: [],
    historyCoverage: 0,
    historyOrigin: 'none',
    limitations: ['NO_PIPELINES'],
    signal: null,
  }
}

const average = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
