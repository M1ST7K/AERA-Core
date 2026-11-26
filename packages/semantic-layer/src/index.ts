import { attribute } from '@aera/attribution'
import {
  activeDataQualityIssues,
  buildDataQualityReport,
  degradedMetricKeys,
  withAvailableCapabilities,
  type DataQualityReport,
} from '@aera/data-quality'
import {
  isTimeZone,
  isOutcomeBearing,
  policyFromSuggestions,
  suggestAuthority,
  type Connection,
  type CanonicalRecord,
  type FunnelStageEvidence,
  type InsightEvidenceProjection,
  type MetricResult,
  type Period,
  type RevenueTruth,
  type SourceAuthorityPolicy,
  type Workspace,
} from '@aera/domain'
import { buildIdentityGraph } from '@aera/identity'
import type { WorkspaceRepository } from '@aera/ingestion'
import { evaluateInsights, type Insight } from '@aera/insights'
import {
  analyze,
  businessPeriod,
  DEFAULT_RECONCILIATION_THRESHOLD_PERCENT,
  latestMatureReconciliation,
  reconcileSources,
  type Analysis,
  type AnalysisInput,
  type MatureCacPlan,
  type MetricKey,
  type SourceReconciliation,
} from '@aera/metrics'
import {
  dimensionFilterActive,
  restrictForDimensions,
  type AnalyticsDimensionFilter,
  type DimensionLimitation,
} from './dimensions'
import { projectInsightEvidenceMap } from './evidence'
import { calculateRevenueTruth } from './revenue-truth'
import { latestMatureCacPlan } from './cac-plan'

export { projectInsightEvidence, projectInsightEvidenceMap } from './evidence'
export { calculateRevenueTruth } from './revenue-truth'
export { latestMatureCacPlan } from './cac-plan'
export { explainedRecord, explainMetric, type MetricExplanation } from './explain'
export {
  pinnedKpiKeys,
  resolveKpis,
  resolveUserKpis,
  structurallyUnavailable,
  type KpiDropReason,
  type ResolvedKpis,
} from './kpi-preference'
export {
  dimensionFilterActive,
  restrictForDimensions,
  type AnalyticsDimensionFilter,
  type DimensionLimitation,
} from './dimensions'
export { insightFingerprint, isMaterialTrustedActionable, rankInsights } from '@aera/insights'

export type WorkspaceAnalysis = {
  workspace: Workspace
  connections: Connection[]
  policy: SourceAuthorityPolicy
  current: Analysis
  comparison: Analysis
  dataQuality: DataQualityReport
  revenueTruth: RevenueTruth
  insights: Insight[]
  insightEvidence: Record<string, InsightEvidenceProjection[]>
  /** Empty when the request did not filter. Present codes explain an empty or narrowed slice. */
  limitations: DimensionLimitation[]
  /** Canonical rows the metrics were computed from, after disconnected sources and dimension filters. */
  scopedRecords: CanonicalRecord[]
  /** The inputs both periods were analysed from, so an additive metric can be checked against its rows. */
  input: AnalysisInput
  /** Latest mature business-period reconciliation behind the reconciliation insight; null if filtered or none. */
  reconciliation: SourceReconciliation | null
  /** Latest mature business-period CAC-plan evaluation; null for filtered analysis or without plans. */
  cacPlan: MatureCacPlan | null
}

function reconciliationInput(
  workspace: Workspace,
  connections: Connection[],
  records: CanonicalRecord[],
  now: Date,
) {
  return {
    reportingPeriod: workspace.reportingPeriod ?? 'calendar_month',
    timezone: isTimeZone(workspace.timezone) ? workspace.timezone : 'UTC',
    baseCurrency: workspace.baseCurrency,
    connections,
    records,
    thresholdPercent:
      workspace.reconciliationThresholdPercent ?? DEFAULT_RECONCILIATION_THRESHOLD_PERCENT,
    now,
  }
}

/**
 * Cross-source reconciliation of one business period (`offset` periods before the current one,
 * in the workspace zone and reporting period). Disconnected sources take no part.
 */
export async function reconcileWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date; offset: number },
): Promise<SourceReconciliation> {
  const [workspace, connections, records] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
  ])
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const ids = new Set(active.map((c) => c.id))
  const input = reconciliationInput(
    workspace,
    active,
    records.filter((r) => ids.has(r.connectionId)),
    options.now,
  )
  return reconcileSources({
    ...input,
    period: businessPeriod(input.reportingPeriod, input.timezone, options.now, options.offset),
  })
}

const DAY_MS = 86_400_000

/** Default period: last N full days ending now, compared with the preceding N days. */
export function defaultPeriods(now: Date, days = 30): { period: Period; comparison: Period } {
  const to = now.getTime()
  const from = to - days * DAY_MS
  return {
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    comparison: {
      from: new Date(from - days * DAY_MS).toISOString(),
      to: new Date(from).toISOString(),
    },
  }
}

export async function resolvePolicy(
  repo: WorkspaceRepository,
  connections: Connection[],
): Promise<SourceAuthorityPolicy> {
  const stored = await repo.getAuthority()
  if (stored) return stored
  return policyFromSuggestions(repo.workspaceId, suggestAuthority(connections))
}

/**
 * Home KPIs are chosen from what the connected sources can support (blueprint §33): the
 * dashboard never shows a KPI slot whose data cannot exist for this workspace.
 */
export function selectHomeKpis(connections: readonly Connection[]): MetricKey[] {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const has = (pick: (c: Connection) => boolean) => active.some(pick)
  const payments = has((c) => c.capabilities.payments && c.capabilities.verifiedRevenue)
  const outcomes = has(
    (c) => c.capabilities.opportunities || c.capabilities.bookings || c.capabilities.orders,
  )
  const intents = has(
    (c) => c.capabilities.leads || c.capabilities.opportunities || c.capabilities.bookings,
  )
  const sessions = has((c) => c.capabilities.webSessions)
  const expected = has((c) => c.capabilities.expectedValue)

  const picks: MetricKey[] = []
  if (payments) picks.push('verified_paid_revenue')
  else if (expected) picks.push('expected_revenue')
  if (outcomes) picks.push('completed_outcomes')
  if (intents && outcomes) picks.push('lead_to_completed_rate')
  if (sessions && payments) picks.push('revenue_attribution_coverage')
  else if (payments && outcomes) picks.push('avg_verified_revenue_per_completed')
  else if (outcomes) picks.push('cancellation_rate')
  if (picks.length < 4 && intents) picks.push('new_intents')
  if (picks.length < 4 && outcomes && !picks.includes('cancellation_rate'))
    picks.push('cancellation_rate')
  return picks.slice(0, 4)
}

/**
 * The semantic layer: the only path from canonical data to numbers shown to users or to the
 * future AI analyst (blueprint §43). Everything here is deterministic and provider-agnostic.
 */
export async function analyzeWorkspace(
  repo: WorkspaceRepository,
  options: {
    period: Period
    comparison: Period
    now: Date
    filters?: AnalyticsDimensionFilter
    /** Reuse an existing request-local canonical snapshot instead of reading it again. */
    records?: CanonicalRecord[]
  },
): Promise<WorkspaceAnalysis> {
  const [workspace, allConnections, allRecords, linkRules, persistedIssues, decisions] =
    await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      options.records ?? repo.listRecords(),
      repo.listLinkRules(),
      repo.listDataQualityIssues(),
      repo.listPaymentDecisions(),
    ])
  const removed = new Set(
    allConnections.filter((c) => c.health.status === 'disconnected').map((c) => c.id),
  )
  const liveConnections = allConnections.filter((c) => !removed.has(c.id))
  const liveIssues = activeDataQualityIssues(persistedIssues, liveConnections)
  const activeConnections = withAvailableCapabilities(liveConnections, liveIssues)
  const activeRecords = allRecords.filter((r) => !removed.has(r.connectionId))
  const filtered =
    options.filters && dimensionFilterActive(options.filters)
      ? restrictForDimensions({
          connections: activeConnections,
          records: activeRecords,
          linkRules,
          decisions,
          now: options.now.toISOString(),
          filter: options.filters,
        })
      : null
  const connections = filtered?.connections ?? activeConnections
  const records = filtered?.records ?? activeRecords
  // Source filters may narrow the analysis further: only issues for the exact
  // selected tenant sources can degrade metrics or appear in the report.
  const issues = activeDataQualityIssues(liveIssues, connections)
  const limitations = filtered?.limitations ?? []
  const policy = await resolvePolicy(repo, connections)
  const graph = buildIdentityGraph(records, linkRules, options.now.toISOString(), decisions)
  const attribution = attribute(graph)
  const input: AnalysisInput = {
    workspace,
    connections,
    policy,
    records,
    graph,
    attribution,
    degradedMetricKeys: degradedMetricKeys(issues),
    now: options.now,
  }
  const current = filtered?.conceal
    ? concealAnalysis(analyze(input, options.period))
    : analyze(input, options.period)
  const comparison = filtered?.conceal
    ? concealAnalysis(analyze(input, options.comparison))
    : analyze(input, options.comparison)
  const dataQuality = buildDataQualityReport(issues, {
    workspaceId: workspace.id,
    connections,
    analysis: current,
    now: options.now,
  })
  const revenueTruth = calculateRevenueTruth({ analysis: current, dataQuality })
  const reconciliation = filtered
    ? null
    : latestMatureReconciliation(
        reconciliationInput(workspace, activeConnections, activeRecords, options.now),
      )
  const cacPlan = filtered ? null : latestMatureCacPlan(input)
  const insights = evaluateInsights({
    current,
    comparison,
    connections,
    issues,
    now: options.now,
    reconciliation,
    cacPlan,
  })
  const insightEvidence = projectInsightEvidenceMap({ insights, analysis: current, dataQuality })
  return {
    workspace,
    connections,
    policy,
    current,
    comparison,
    dataQuality,
    revenueTruth,
    insights,
    insightEvidence,
    limitations,
    scopedRecords: records,
    input,
    reconciliation,
    cacPlan,
  }
}

function concealAnalysis(analysis: Analysis): Analysis {
  const metrics = { ...analysis.metrics }
  for (const key of Object.keys(metrics) as MetricKey[]) {
    const metric = metrics[key]
    metrics[key] = concealMetric(metric)
  }
  return {
    ...analysis,
    metrics,
    funnel: analysis.funnel.map((stage) => ({
      ...stage,
      value: null,
      conversionFromPrevious: null,
      trust: 'UNAVAILABLE',
    })),
    sources: [],
    revenue: { daily: [], byConnection: [], byProduct: [] },
    campaigns: [],
    cac: { ...analysis.cac, rows: [] },
  }
}

function concealMetric(metric: MetricResult): MetricResult {
  const next: MetricResult = {
    key: metric.key,
    unit: metric.unit,
    value: null,
    trust: 'UNAVAILABLE',
    availability: 'unavailable',
    unavailableReason: 'DIMENSION_UNAVAILABLE',
    provenance: metric.provenance,
    calculatedAt: metric.calculatedAt,
    calculationVersion: metric.calculationVersion,
    dataFreshnessSeconds: metric.dataFreshnessSeconds,
  }
  if (metric.currency !== undefined) next.currency = metric.currency
  if (metric.revenueType !== undefined) next.revenueType = metric.revenueType
  return next
}

export type CrmFunnelLimitation =
  | 'OBSERVED_HISTORY_ONLY'
  | 'STAGE_ORDER_UNAVAILABLE'
  | 'CHANNEL_ATTRIBUTION_UNAVAILABLE'
  | 'CURRENCY_MISMATCH'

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
}

export type CrmFunnelProjection = {
  version: 1
  currency: string
  historyMode: 'observed'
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

function stageKey(connectionId: string, pipelineId: string, stageId: string) {
  return `${connectionId}\u0000${pipelineId}\u0000${stageId}`
}

export async function crmFunnelWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date },
): Promise<CrmFunnelProjection> {
  const [workspace, allConnections, allRecords] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
  ])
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
  const limitations = new Set<CrmFunnelLimitation>(['OBSERVED_HISTORY_ONLY'])

  type StageMeta = FunnelStageEvidence & { state: CanonicalRecord['state'] | null }
  const stages = new Map<string, StageMeta>()
  const pipelineNames = new Map<string, string>()
  for (const connection of connections) {
    const catalog = connection.config?.['pipelineCatalog']
    if (!Array.isArray(catalog)) continue
    for (const pipeline of catalog as PipelineCatalog) {
      if (!pipeline?.id) continue
      pipelineNames.set(`${connection.id}\u0000${pipeline.id}`, pipeline.name ?? pipeline.id)
      for (const stage of pipeline.stages ?? []) {
        if (!stage?.id) continue
        const key = stageKey(connection.id, pipeline.id, stage.id)
        stages.set(key, {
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
      state: record.state ?? known?.state ?? null,
    })
    if (current.pipelineName)
      pipelineNames.set(`${record.connectionId}\u0000${current.pipelineId}`, current.pipelineName)
  }

  const currentByStage = new Map<string, CanonicalRecord[]>()
  const reachedByStage = new Map<string, Set<string>>()
  const durationsByStage = new Map<string, number[]>()
  const channelsByPipeline = new Map<string, Map<string, CanonicalRecord[]>>()
  const reachedSet = (key: string) => {
    let set = reachedByStage.get(key)
    if (!set) {
      set = new Set<string>()
      reachedByStage.set(key, set)
    }
    return set
  }
  for (const record of records) {
    const current = record.attributes.funnelStage!
    const currentKey = stageKey(record.connectionId, current.pipelineId, current.stageId)
    currentByStage.set(currentKey, [...(currentByStage.get(currentKey) ?? []), record])
    const history = record.attributes.stageHistory ?? []
    const seen = new Set<string>()
    for (const item of history) {
      const key = stageKey(record.connectionId, item.pipelineId, item.stageId)
      if (!seen.has(key)) {
        reachedSet(key).add(record.id)
        seen.add(key)
      }
    }
    if (!seen.has(currentKey)) reachedSet(currentKey).add(record.id)
    for (let index = 0; index + 1 < history.length; index += 1) {
      const from = history[index]!
      const to = history[index + 1]!
      const ms = Date.parse(to.observedAt) - Date.parse(from.observedAt)
      if (ms < 0 || !Number.isFinite(ms)) continue
      const key = stageKey(record.connectionId, from.pipelineId, from.stageId)
      durationsByStage.set(key, [...(durationsByStage.get(key) ?? []), Math.round(ms / 1000)])
    }
    const channel = record.attributes.utm?.source?.trim().toLowerCase()
    if (channel) {
      const pipelineKey = `${record.connectionId}\u0000${current.pipelineId}`
      const group = channelsByPipeline.get(pipelineKey) ?? new Map<string, CanonicalRecord[]>()
      group.set(channel, [...(group.get(channel) ?? []), record])
      channelsByPipeline.set(pipelineKey, group)
    }
  }

  const pipelineKeys = new Set<string>()
  for (const [key, stage] of stages) {
    const [connectionId] = key.split('\u0000')
    pipelineKeys.add(`${connectionId}\u0000${stage.pipelineId}`)
  }
  const pipelines: CrmFunnelPipeline[] = []
  const signals: CrmFunnelSignal[] = []
  for (const pipelineKey of pipelineKeys) {
    const [connectionId, pipelineId] = pipelineKey.split('\u0000') as [string, string]
    const connection = byConnection.get(connectionId)
    if (!connection) continue
    const stageRows = [...stages.entries()]
      .filter(
        ([key, stage]) =>
          key.startsWith(`${connectionId}\u0000`) && stage.pipelineId === pipelineId,
      )
      .map(([key, stage]) => ({ key, stage }))
    if (stageRows.some(({ stage }) => stage.order === undefined))
      limitations.add('STAGE_ORDER_UNAVAILABLE')
    stageRows.sort(
      (a, b) =>
        (a.stage.order ?? Number.MAX_SAFE_INTEGER) - (b.stage.order ?? Number.MAX_SAFE_INTEGER) ||
        a.stage.stageId.localeCompare(b.stage.stageId),
    )
    const funnelStages: CrmFunnelStage[] = stageRows.map(({ key, stage }, index) => {
      const current = currentByStage.get(key) ?? []
      const reached = reachedByStage.get(key)?.size ?? current.length
      const previousReached =
        index > 0 ? (reachedByStage.get(stageRows[index - 1]!.key)?.size ?? 0) : null
      const values = current.map((record) => record.attributes.expectedValue).filter(Boolean)
      const mismatched = values.some((value) => value!.currency !== workspace.baseCurrency)
      if (mismatched) limitations.add('CURRENCY_MISMATCH')
      const matching = values.filter((value) => value!.currency === workspace.baseCurrency)
      const durations = durationsByStage.get(key) ?? []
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
        reachedCount: reached,
        conversionFromPrevious:
          previousReached === null || previousReached === 0
            ? null
            : Math.round((reached * 1000) / previousReached) / 10,
        averageTimeSeconds: mean(durations),
        medianTimeSeconds: median(durations),
      }
    })
    for (let index = 1; index < funnelStages.length; index += 1) {
      const from = funnelStages[index - 1]!
      const to = funnelStages[index]!
      if (
        from.order === null ||
        to.order === null ||
        from.reachedCount < 10 ||
        to.conversionFromPrevious === null ||
        to.conversionFromPrevious >= 50
      )
        continue
      signals.push({
        type: 'STAGE_DROP',
        connectionId,
        pipelineId,
        fromStageId: from.stageId,
        toStageId: to.stageId,
        fromReached: from.reachedCount,
        toReached: to.reachedCount,
        conversionPercent: to.conversionFromPrevious,
      })
    }
    const channelGroups = channelsByPipeline.get(pipelineKey)
    if (!channelGroups || channelGroups.size === 0)
      limitations.add('CHANNEL_ATTRIBUTION_UNAVAILABLE')
    const channels = [...(channelGroups?.entries() ?? [])]
      .map(([key, rows]): CrmFunnelChannel => {
        const values = rows.map((record) => record.attributes.expectedValue).filter(Boolean)
        const matching = values.filter((value) => value!.currency === workspace.baseCurrency)
        return {
          key,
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
      name: pipelineNames.get(pipelineKey) ?? pipelineId,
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
    pipelines,
    signals,
    limitations: [...limitations],
    calculatedAt: options.now.toISOString(),
  }
}