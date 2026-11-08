import {
  isOutcomeBearing,
  type CanonicalRecord,
  type FunnelStageEvidence,
  type FunnelStageTransition,
  type Period,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'

export type CrmFunnelLimitation =
  | 'OBSERVED_HISTORY_ONLY'
  | 'STAGE_ORDER_UNAVAILABLE'
  | 'CHANNEL_ATTRIBUTION_UNAVAILABLE'
  | 'CURRENCY_MISMATCH'

export type CrmFunnelStageChannel = {
  key: string
  reachedCount: number
  shareOfAttributedPercent: number
}

export type CrmFunnelStage = {
  stageId: string
  name: string
  order: number | null
  state: CanonicalRecord['state'] | null
  currentCount: number
  currentValueMinor: number | null
  reachedCount: number
  conversionFromPrevious: number | null
  averageTimeSeconds: number | null
  medianTimeSeconds: number | null
  attributedReachedCount: number
  channels: CrmFunnelStageChannel[]
}

export type CrmFunnelChannel = {
  key: string
  currentCount: number
  currentValueMinor: number | null
}

export type CrmFunnelPipeline = {
  connectionId: string
  connectionName: string
  pipelineId: string
  name: string
  stages: CrmFunnelStage[]
  channels: CrmFunnelChannel[]
}

export type CrmFunnelSignal = {
  type: 'STAGE_DROP'
  connectionId: string
  pipelineId: string
  fromStageId: string
  toStageId: string
  fromReached: number
  toReached: number
  conversionPercent: number
  baselineFromReached: number
  baselineToReached: number
  baselineConversionPercent: number
  deltaPercentagePoints: number
}

export type CrmFunnelProjection = {
  version: 1
  currency: string
  /** Compatibility with #203. Detailed provenance is exposed by `historyEvidence`. */
  historyMode: 'observed'
  historyEvidence: 'provider_or_observed'
  period: Period
  comparison: Period
  pipelines: CrmFunnelPipeline[]
  signals: CrmFunnelSignal[]
  limitations: CrmFunnelLimitation[]
  calculatedAt: string
}

type PipelineCatalog = Array<{
  id: string
  name?: string
  order?: number
  stages?: Array<{ id: string; name?: string; order?: number; state?: CanonicalRecord['state'] }>
}>

type StageMeta = FunnelStageEvidence & { state: CanonicalRecord['state'] | null }
type StageRow = { key: string; stage: StageMeta }
type StagePoint = FunnelStageTransition

const DAY_MS = 86_400_000
const MIN_SIGNAL_COHORT = 10

const median = (values: number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2)
}

const mean = (values: number[]): number | null =>
  values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null

const percent = (numerator: number, denominator: number) =>
  denominator === 0 ? null : Math.round((numerator * 1000) / denominator) / 10

const within = (at: string, period: Period) => at >= period.from && at < period.to

function defaultPeriods(now: Date): { period: Period; comparison: Period } {
  const to = now.getTime()
  const from = to - 30 * DAY_MS
  return {
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    comparison: {
      from: new Date(from - 30 * DAY_MS).toISOString(),
      to: new Date(from).toISOString(),
    },
  }
}

function periods(
  now: Date,
  period?: Period,
  comparison?: Period,
): { period: Period; comparison: Period } {
  if (!period) return defaultPeriods(now)
  if (comparison) return { period, comparison }
  const width = Date.parse(period.to) - Date.parse(period.from)
  return {
    period,
    comparison: {
      from: new Date(Date.parse(period.from) - width).toISOString(),
      to: period.from,
    },
  }
}

function stageKey(connectionId: string, pipelineId: string, stageId: string) {
  return `${connectionId}\u0000${pipelineId}\u0000${stageId}`
}

function pipelineKey(connectionId: string, pipelineId: string) {
  return `${connectionId}\u0000${pipelineId}`
}

function directChannel(record: CanonicalRecord): string | null {
  const channel = record.attributes.utm?.source?.trim().toLowerCase()
  return channel || null
}

function transitionPoints(record: CanonicalRecord): StagePoint[] {
  const history = [...(record.attributes.stageHistory ?? [])].sort((a, b) =>
    a.observedAt.localeCompare(b.observedAt),
  )
  const current = record.attributes.funnelStage
  if (current) {
    const last = history.at(-1)
    if (!last || last.pipelineId !== current.pipelineId || last.stageId !== current.stageId) {
      history.push({ ...current, evidence: 'observed' })
      history.sort((a, b) => a.observedAt.localeCompare(b.observedAt))
    }
  }
  const result: StagePoint[] = []
  for (const point of history) {
    const last = result.at(-1)
    if (last?.pipelineId === point.pipelineId && last.stageId === point.stageId) continue
    result.push(point)
  }
  return result
}

function cohort(
  records: readonly CanonicalRecord[],
  connectionId: string,
  pipelineId: string,
  fromStageId: string,
  toStageId: string,
  period: Period,
): { from: number; to: number; conversion: number | null } {
  let from = 0
  let to = 0
  for (const record of records) {
    if (record.connectionId !== connectionId) continue
    const points = transitionPoints(record)
    // Cohort membership is defined by the first ever visit to the source stage. Filtering by
    // period first would count a reopened/backward-moving deal in both baseline and current.
    const fromIndex = points.findIndex(
      (point) => point.pipelineId === pipelineId && point.stageId === fromStageId,
    )
    if (fromIndex < 0 || !within(points[fromIndex]!.observedAt, period)) continue
    from += 1
    const reachedTo = points
      .slice(fromIndex + 1)
      .some(
        (point) =>
          point.pipelineId === pipelineId &&
          point.stageId === toStageId &&
          point.observedAt < period.to,
      )
    if (reachedTo) to += 1
  }
  return { from, to, conversion: percent(to, from) }
}

function stageChannels(records: readonly CanonicalRecord[]): {
  attributedReachedCount: number
  channels: CrmFunnelStageChannel[]
} {
  const groups = new Map<string, number>()
  for (const record of records) {
    const channel = directChannel(record)
    if (!channel) continue
    groups.set(channel, (groups.get(channel) ?? 0) + 1)
  }
  const attributedReachedCount = [...groups.values()].reduce((sum, value) => sum + value, 0)
  return {
    attributedReachedCount,
    channels: [...groups.entries()]
      .map(([key, reachedCount]) => ({
        key,
        reachedCount,
        shareOfAttributedPercent:
          attributedReachedCount === 0
            ? 0
            : Math.round((reachedCount * 1000) / attributedReachedCount) / 10,
      }))
      .sort((a, b) => b.reachedCount - a.reachedCount || a.key.localeCompare(b.key)),
  }
}

export async function crmFunnelWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date; period?: Period; comparison?: Period },
): Promise<CrmFunnelProjection> {
  const [workspace, allConnections, allRecords] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
  ])
  const selected = periods(options.now, options.period, options.comparison)
  const connections = allConnections.filter(
    (connection) =>
      connection.health.status !== 'disconnected' &&
      (connection.capabilities.opportunities ||
        connection.category === 'crm' ||
        connection.category === 'sales'),
  )
  const byConnection = new Map(connections.map((connection) => [connection.id, connection]))
  const records = allRecords.filter(
    (record) =>
      !record.deleted &&
      byConnection.has(record.connectionId) &&
      isOutcomeBearing(record.canonicalType) &&
      Boolean(record.attributes.funnelStage),
  )
  const limitations = new Set<CrmFunnelLimitation>()
  if (
    records.some((record) => {
      const history = record.attributes.stageHistory ?? []
      return history.length === 0 || history.some((point) => point.evidence === 'observed')
    })
  )
    limitations.add('OBSERVED_HISTORY_ONLY')

  const stages = new Map<string, StageMeta>()
  const pipelineNames = new Map<string, string>()
  for (const connection of connections) {
    const catalog = connection.config?.['pipelineCatalog']
    if (!Array.isArray(catalog)) continue
    for (const pipeline of catalog as PipelineCatalog) {
      if (!pipeline?.id) continue
      pipelineNames.set(pipelineKey(connection.id, pipeline.id), pipeline.name ?? pipeline.id)
      for (const stage of pipeline.stages ?? []) {
        if (!stage?.id) continue
        stages.set(stageKey(connection.id, pipeline.id, stage.id), {
          pipelineId: pipeline.id,
          stageId: stage.id,
          observedAt: '',
          ...(pipeline.name ? { pipelineName: pipeline.name } : {}),
          ...(stage.name ? { stageName: stage.name } : {}),
          ...(typeof stage.order === 'number' ? { order: stage.order } : {}),
          state: stage.state ?? null,
        })
      }
    }
  }
  for (const record of records) {
    const current = record.attributes.funnelStage!
    const key = stageKey(record.connectionId, current.pipelineId, current.stageId)
    const known = stages.get(key)
    stages.set(key, {
      ...current,
      ...(known?.pipelineName && !current.pipelineName ? { pipelineName: known.pipelineName } : {}),
      ...(known?.stageName && !current.stageName ? { stageName: known.stageName } : {}),
      ...(known?.order !== undefined && current.order === undefined ? { order: known.order } : {}),
      state: known?.state ?? record.state ?? null,
    })
    if (current.pipelineName)
      pipelineNames.set(pipelineKey(record.connectionId, current.pipelineId), current.pipelineName)
  }

  const currentByStage = new Map<string, CanonicalRecord[]>()
  const reachedByStage = new Map<string, Map<string, CanonicalRecord>>()
  const durationsByStage = new Map<string, number[]>()
  const channelsByPipeline = new Map<string, Map<string, CanonicalRecord[]>>()
  const reached = (key: string) => {
    let map = reachedByStage.get(key)
    if (!map) {
      map = new Map<string, CanonicalRecord>()
      reachedByStage.set(key, map)
    }
    return map
  }

  for (const record of records) {
    const current = record.attributes.funnelStage!
    const currentKey = stageKey(record.connectionId, current.pipelineId, current.stageId)
    currentByStage.set(currentKey, [...(currentByStage.get(currentKey) ?? []), record])
    const points = transitionPoints(record)
    const seen = new Set<string>()
    for (const point of points) {
      const key = stageKey(record.connectionId, point.pipelineId, point.stageId)
      if (!seen.has(key)) {
        reached(key).set(record.id, record)
        seen.add(key)
      }
    }
    if (!seen.has(currentKey)) reached(currentKey).set(record.id, record)
    for (let index = 0; index + 1 < points.length; index += 1) {
      const from = points[index]!
      const to = points[index + 1]!
      const ms = Date.parse(to.observedAt) - Date.parse(from.observedAt)
      if (ms < 0 || !Number.isFinite(ms)) continue
      const key = stageKey(record.connectionId, from.pipelineId, from.stageId)
      durationsByStage.set(key, [...(durationsByStage.get(key) ?? []), Math.round(ms / 1000)])
    }
    const channel = directChannel(record)
    if (channel) {
      const key = pipelineKey(record.connectionId, current.pipelineId)
      const group = channelsByPipeline.get(key) ?? new Map<string, CanonicalRecord[]>()
      group.set(channel, [...(group.get(channel) ?? []), record])
      channelsByPipeline.set(key, group)
    }
  }

  const pipelineKeys = new Set<string>()
  for (const [key, stage] of stages) {
    const [connectionId] = key.split('\u0000')
    pipelineKeys.add(pipelineKey(connectionId!, stage.pipelineId))
  }
  const pipelines: CrmFunnelPipeline[] = []
  const signals: CrmFunnelSignal[] = []
  for (const key of pipelineKeys) {
    const [connectionId, pipelineId] = key.split('\u0000') as [string, string]
    const connection = byConnection.get(connectionId)
    if (!connection) continue
    const stageRows: StageRow[] = [...stages.entries()]
      .filter(
        ([stageMapKey, stage]) =>
          stageMapKey.startsWith(`${connectionId}\u0000`) && stage.pipelineId === pipelineId,
      )
      .map(([stageMapKey, stage]) => ({ key: stageMapKey, stage }))
    if (stageRows.some(({ stage }) => stage.order === undefined))
      limitations.add('STAGE_ORDER_UNAVAILABLE')
    stageRows.sort(
      (a, b) =>
        (a.stage.order ?? Number.MAX_SAFE_INTEGER) - (b.stage.order ?? Number.MAX_SAFE_INTEGER) ||
        a.stage.stageId.localeCompare(b.stage.stageId),
    )

    const funnelStages: CrmFunnelStage[] = stageRows.map(({ key: stageMapKey, stage }, index) => {
      const current = currentByStage.get(stageMapKey) ?? []
      const reachedRows = [...(reachedByStage.get(stageMapKey)?.values() ?? [])]
      const previousReached =
        index > 0 ? (reachedByStage.get(stageRows[index - 1]!.key)?.size ?? 0) : null
      const values = current.map((record) => record.attributes.expectedValue).filter(Boolean)
      const mismatched = values.some((value) => value!.currency !== workspace.baseCurrency)
      if (mismatched) limitations.add('CURRENCY_MISMATCH')
      const matching = values.filter((value) => value!.currency === workspace.baseCurrency)
      const durations = durationsByStage.get(stageMapKey) ?? []
      const contribution = stageChannels(reachedRows)
      if (reachedRows.length > 0 && contribution.attributedReachedCount === 0)
        limitations.add('CHANNEL_ATTRIBUTION_UNAVAILABLE')
      return {
        stageId: stage.stageId,
        name: stage.stageName ?? stage.stageId,
        order: stage.order ?? null,
        state: stage.state,
        currentCount: current.length,
        currentValueMinor:
          matching.length === 0
            ? null
            : matching.reduce((sum, value) => sum + value!.amountMinor, 0),
        reachedCount: reachedRows.length,
        conversionFromPrevious:
          previousReached === null || previousReached === 0
            ? null
            : Math.round((reachedRows.length * 1000) / previousReached) / 10,
        averageTimeSeconds: mean(durations),
        medianTimeSeconds: median(durations),
        ...contribution,
      }
    })

    for (let index = 1; index < funnelStages.length; index += 1) {
      const from = funnelStages[index - 1]!
      const to = funnelStages[index]!
      if (from.order === null || to.order === null) continue
      const current = cohort(
        records,
        connectionId,
        pipelineId,
        from.stageId,
        to.stageId,
        selected.period,
      )
      const baseline = cohort(
        records,
        connectionId,
        pipelineId,
        from.stageId,
        to.stageId,
        selected.comparison,
      )
      if (
        current.from < MIN_SIGNAL_COHORT ||
        baseline.from < MIN_SIGNAL_COHORT ||
        current.conversion === null ||
        baseline.conversion === null ||
        current.to * baseline.from >= baseline.to * current.from
      )
        continue
      signals.push({
        type: 'STAGE_DROP',
        connectionId,
        pipelineId,
        fromStageId: from.stageId,
        toStageId: to.stageId,
        fromReached: current.from,
        toReached: current.to,
        conversionPercent: current.conversion,
        baselineFromReached: baseline.from,
        baselineToReached: baseline.to,
        baselineConversionPercent: baseline.conversion,
        deltaPercentagePoints: Math.round((current.conversion - baseline.conversion) * 10) / 10,
      })
    }

    const channelGroups = channelsByPipeline.get(key)
    if (!channelGroups || channelGroups.size === 0)
      limitations.add('CHANNEL_ATTRIBUTION_UNAVAILABLE')
    const channels = [...(channelGroups?.entries() ?? [])]
      .map(([channelKey, rows]): CrmFunnelChannel => {
        const values = rows.map((record) => record.attributes.expectedValue).filter(Boolean)
        const matching = values.filter((value) => value!.currency === workspace.baseCurrency)
        return {
          key: channelKey,
          currentCount: rows.length,
          currentValueMinor:
            matching.length === 0
              ? null
              : matching.reduce((sum, value) => sum + value!.amountMinor, 0),
        }
      })
      .sort((a, b) => b.currentCount - a.currentCount || a.key.localeCompare(b.key))

    pipelines.push({
      connectionId,
      connectionName: connection.displayName,
      pipelineId,
      name: pipelineNames.get(key) ?? pipelineId,
      stages: funnelStages,
      channels,
    })
  }

  pipelines.sort(
    (a, b) =>
      a.connectionName.localeCompare(b.connectionName) ||
      a.name.localeCompare(b.name) ||
      a.pipelineId.localeCompare(b.pipelineId),
  )
  return {
    version: 1,
    currency: workspace.baseCurrency,
    historyMode: 'observed',
    historyEvidence: 'provider_or_observed',
    period: selected.period,
    comparison: selected.comparison,
    pipelines,
    signals,
    limitations: [...limitations],
    calculatedAt: options.now.toISOString(),
  }
}
