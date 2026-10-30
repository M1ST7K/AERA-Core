import { attribute } from '@aera/attribution'
import {
  OPEN_OUTCOME_STATES,
  isConnectionDegrading,
  isOutcomeBearing,
  pickAuthoritative,
  policyFromSuggestions,
  suggestAuthority,
  type CanonicalRecord,
  type Connection,
  type SourceAuthorityPolicy,
  type TrustClass,
} from '@aera/domain'
import { buildIdentityGraph, type IdentityGraph } from '@aera/identity'
import type { WorkspaceRepository } from '@aera/ingestion'

/**
 * Deal scoring and the revenue forecast (market TZ item 9). The probability of an open deal is
 * the win rate of closed deals of the same pipeline that reached its stage, adjusted for the
 * deal's age, its channel and moves back through the funnel. Every number says what it rests
 * on. Expected revenue is a forecast and never mixes with paid revenue.
 */

export const DEAL_FORECAST_LIMITS = {
  /** Closed deals of this many days back form the history. */
  historyDays: 365,
  /** Closed deals a win rate needs before it is used. */
  minClosed: 10,
  /** Won deals the age adjustment needs. */
  minWonForAge: 5,
  /** Closed deals of one channel its adjustment needs. */
  minChannelClosed: 10,
  maxItems: 200,
} as const

/**
 * Catalog entries of the forecast metrics (docs/metrics/catalog.md, «Deal forecast»). They live on
 * the deal-forecast DTO, not on `Analysis`, and are separate from the fixed-weight
 * `weighted_pipeline_revenue`.
 */
export const DEAL_FORECAST_METRICS = [
  {
    key: 'deal_win_probability',
    unit: 'ratio',
    trustWhenHealthy: 'ESTIMATED',
    unavailableWhen: [
      'NOT_ENOUGH_HISTORY: fewer than 10 closed deals in the stage and in its pipeline',
    ],
  },
  {
    key: 'deal_expected_revenue',
    unit: 'money',
    trustWhenHealthy: 'ESTIMATED',
    unavailableWhen: ['no probability', 'AMOUNT_UNKNOWN', 'CURRENCY_MISMATCH'],
  },
  {
    key: 'historical_weighted_pipeline',
    unit: 'money',
    trustWhenHealthy: 'ESTIMATED',
    unavailableWhen: ['no open deal has both a probability and an amount'],
  },
] as const satisfies ReadonlyArray<{
  key: string
  unit: 'ratio' | 'money'
  trustWhenHealthy: TrustClass
  unavailableWhen: readonly string[]
}>

export const FORECAST_CATEGORIES = ['commit', 'best_case', 'pipeline'] as const
export type ForecastCategory = (typeof FORECAST_CATEGORIES)[number]

export type DealForecastFactor =
  | { code: 'stage_win_rate'; multiplier: null; rate: number; closed: number; won: number }
  | { code: 'pipeline_win_rate'; multiplier: null; rate: number; closed: number; won: number }
  | { code: 'age'; multiplier: number; ageDays: number; medianWonDays: number; p90WonDays: number }
  | { code: 'channel'; multiplier: number; channel: string; rate: number; closed: number }
  | { code: 'moved_back'; multiplier: number }

/** A forecast is an estimate; it degrades with its sources and is unavailable without history. */
export type ForecastTrust = Extract<TrustClass, 'ESTIMATED' | 'DEGRADED' | 'UNAVAILABLE'>

export type ScoredDeal = {
  recordId: string
  label: string | null
  connectionId: string
  connectionName: string
  pipelineId: string
  stageId: string
  stageName: string
  /** The stage's category from its own win rate; deals of an unknown stage are pipeline. */
  category: ForecastCategory
  /** 0–1; null when the history is too short to say. */
  probability: number | null
  amountMinor: number | null
  /** amount × probability in the base currency; null when either is unknown. */
  expectedMinor: number | null
  trust: ForecastTrust
  ageDays: number
  factors: DealForecastFactor[]
}

export type DealForecastLimitation =
  'NOT_ENOUGH_HISTORY' | 'STAGE_HISTORY_UNAVAILABLE' | 'CURRENCY_MISMATCH' | 'AMOUNT_UNKNOWN'

export type DealForecast = {
  version: 1
  currency: string
  /** Forecast only; paid revenue is reported elsewhere. */
  revenueType: 'EXPECTED_REVENUE'
  totals: {
    openDeals: number
    /** Σ amount × probability over deals where both are known. */
    weightedMinor: number | null
    /** DEGRADED when a source is unhealthy or some open deals could not be weighted. */
    weightedTrust: ForecastTrust
    byCategory: Record<ForecastCategory, { deals: number; amountMinor: number | null }>
    /** Open deals left out of the weighted sum, and why. */
    withoutProbability: number
    withoutAmount: number
  }
  stages: Array<{
    connectionId: string
    pipelineId: string
    stageId: string
    stageName: string
    category: ForecastCategory
    winRate: number | null
    closed: number
    basis: 'stage' | 'pipeline' | null
  }>
  items: ScoredDeal[]
  limitations: DealForecastLimitation[]
  sources: Array<{ connectionId: string; name: string; closedDeals: number }>
  calculatedAt: string
}

type ResolvedForecastValue =
  | {
      value: NonNullable<CanonicalRecord['attributes']['expectedValue']>
      degrading: boolean
    }
  | null

const DAY = 86_400_000
const WON = new Set<CanonicalRecord['state']>(['completed'])
const LOST = new Set<CanonicalRecord['state']>(['lost', 'cancelled'])
const OPEN = new Set<CanonicalRecord['state']>(OPEN_OUTCOME_STATES)

const key = (...parts: string[]) => parts.join('\u0000')
/** Laplace smoothing: a stage with 3 of 3 won is not a 100 % stage. */
const smoothed = (won: number, closed: number) => (won + 1) / (closed + 2)
const round2 = (value: number) => Math.round(value * 100) / 100

function categoryOf(rate: number | null): ForecastCategory {
  if (rate === null) return 'pipeline'
  if (rate >= 0.7) return 'commit'
  if (rate >= 0.4) return 'best_case'
  return 'pipeline'
}

function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!
}

/** Stages the deal reached in the pipeline it closed in; a move from another pipeline is not credited there. */
function stagesReached(record: CanonicalRecord, pipelineId: string): Set<string> {
  const stages = new Set<string>()
  for (const item of record.attributes.stageHistory ?? [])
    if (item.pipelineId === pipelineId) stages.add(key(item.pipelineId, item.stageId))
  const current = record.attributes.funnelStage
  if (current) stages.add(key(current.pipelineId, current.stageId))
  return stages
}

function hasTransitions(record: CanonicalRecord, pipelineId: string): boolean {
  return (
    (record.attributes.stageHistory ?? []).filter((item) => item.pipelineId === pipelineId).length >
    1
  )
}

/**
 * When the deal closed, from evidence only: the provider's own transition into its final stage,
 * or a modification time later than creation. Connectors that report the creation time as the
 * update time give no closure date, and then the deal has none.
 */
function closedAt(record: CanonicalRecord): number | null {
  const stage = record.attributes.funnelStage
  const last = record.attributes.stageHistory?.at(-1)
  if (
    stage &&
    last &&
    last.evidence === 'provider' &&
    last.pipelineId === stage.pipelineId &&
    last.stageId === stage.stageId
  ) {
    const at = Date.parse(last.observedAt)
    if (Number.isFinite(at)) return at
  }
  const updated = Date.parse(record.updatedAt)
  const created = Date.parse(record.occurredAt)
  return Number.isFinite(updated) && Number.isFinite(created) && updated > created ? updated : null
}

function movedBack(record: CanonicalRecord): boolean {
  const history = record.attributes.stageHistory ?? []
  for (let index = 1; index < history.length; index += 1) {
    const from = history[index - 1]!
    const to = history[index]!
    if (
      from.pipelineId === to.pipelineId &&
      from.order !== undefined &&
      to.order !== undefined &&
      to.order < from.order
    )
      return true
  }
  return false
}

const channelOf = (record: CanonicalRecord) =>
  record.attributes.utm?.source?.trim().toLowerCase() || null

export function forecastDeals(input: {
  records: readonly CanonicalRecord[]
  connections: readonly Connection[]
  baseCurrency: string
  now: Date
  /** Linked copies of a deal forecast elsewhere: still history, never a forecast contribution. */
  duplicates?: ReadonlySet<string>
  /** Workspace resolution of expected value, by outcome record. */
  resolvedValues?: ReadonlyMap<string, ResolvedForecastValue>
  /** Deterministic first-touch source from the workspace identity graph, by outcome record. */
  resolvedChannels?: ReadonlyMap<string, string>
}): DealForecast {
  const now = input.now.getTime()
  const connections = new Map(input.connections.map((connection) => [connection.id, connection]))
  const deals = input.records.filter(
    (record) =>
      !record.deleted &&
      connections.has(record.connectionId) &&
      isOutcomeBearing(record.canonicalType) &&
      record.attributes.funnelStage,
  )
  const resolvedChannel = (record: CanonicalRecord) =>
    input.resolvedChannels?.get(record.id) ?? channelOf(record)
  // A closed deal without a closure date stays in the history: there is no evidence it is old.
  const closed = deals.filter((record) => {
    if (!WON.has(record.state) && !LOST.has(record.state)) return false
    const at = closedAt(record)
    return at === null || (at <= now && at > now - DEAL_FORECAST_LIMITS.historyDays * DAY)
  })
  const open = deals.filter((record) => OPEN.has(record.state) && !input.duplicates?.has(record.id))
  const limitations = new Set<DealForecastLimitation>()

  type Tally = { won: number; closed: number }
  const tally = (map: Map<string, Tally>, at: string, won: boolean) => {
    const row = map.get(at) ?? { won: 0, closed: 0 }
    row.closed += 1
    if (won) row.won += 1
    map.set(at, row)
  }
  const byStage = new Map<string, Tally>()
  const byPipeline = new Map<string, Tally>()
  const byChannel = new Map<string, Tally>()
  const wonDays = new Map<string, number[]>()
  for (const record of closed) {
    const won = WON.has(record.state)
    const stage = record.attributes.funnelStage!
    const pipeline = key(record.connectionId, stage.pipelineId)
    tally(byPipeline, pipeline, won)
    // An imported snapshot shows only the final stage, not the stages the deal went through:
    // only deals with known transitions in this pipeline make a stage's cohort.
    if (hasTransitions(record, stage.pipelineId))
      for (const reached of stagesReached(record, stage.pipelineId))
        tally(byStage, key(record.connectionId, reached), won)
    const channel = resolvedChannel(record)
    if (channel) tally(byChannel, key(pipeline, channel), won)
    const closedTime = won ? closedAt(record) : null
    if (closedTime !== null) {
      const days = (closedTime - Date.parse(record.occurredAt)) / DAY
      if (Number.isFinite(days) && days >= 0)
        wonDays.set(pipeline, [...(wonDays.get(pipeline) ?? []), days])
    }
  }
  const wonAgeByPipeline = new Map(
    [...wonDays.entries()].map(([pipeline, cycles]) => [
      pipeline,
      {
        samples: cycles.length,
        medianWonDays: Math.round(percentile(cycles, 0.5)),
        p90WonDays: Math.round(percentile(cycles, 0.9)),
      },
    ]),
  )
  if (!closed.some((record) => (record.attributes.stageHistory?.length ?? 0) > 1))
    limitations.add('STAGE_HISTORY_UNAVAILABLE')

  const stageInfo = new Map<string, DealForecast['stages'][number]>()
  const stageOf = (record: CanonicalRecord) => {
    const stage = record.attributes.funnelStage!
    const id = key(record.connectionId, stage.pipelineId, stage.stageId)
    const known = stageInfo.get(id)
    if (known) return known
    const own = byStage.get(id)
    const pipeline = byPipeline.get(key(record.connectionId, stage.pipelineId))
    const basis =
      own && own.closed >= DEAL_FORECAST_LIMITS.minClosed
        ? ('stage' as const)
        : pipeline && pipeline.closed >= DEAL_FORECAST_LIMITS.minClosed
          ? ('pipeline' as const)
          : null
    const used = basis === 'stage' ? own! : basis === 'pipeline' ? pipeline! : null
    const winRate = used ? round2(smoothed(used.won, used.closed)) : null
    const info = {
      connectionId: record.connectionId,
      pipelineId: stage.pipelineId,
      stageId: stage.stageId,
      stageName: stage.stageName ?? stage.stageId,
      category: categoryOf(winRate),
      winRate,
      closed: used?.closed ?? 0,
      basis,
    }
    stageInfo.set(id, info)
    return info
  }

  const items: ScoredDeal[] = open.map((record) => {
    const stage = record.attributes.funnelStage!
    const pipeline = key(record.connectionId, stage.pipelineId)
    const info = stageOf(record)
    const factors: DealForecastFactor[] = []
    let probability: number | null = null
    if (info.basis) {
      const tallyUsed =
        info.basis === 'stage'
          ? byStage.get(key(record.connectionId, stage.pipelineId, stage.stageId))!
          : byPipeline.get(pipeline)!
      factors.push({
        code: info.basis === 'stage' ? 'stage_win_rate' : 'pipeline_win_rate',
        multiplier: null,
        rate: info.winRate!,
        closed: tallyUsed.closed,
        won: tallyUsed.won,
      })
      probability = info.winRate!
    }

    const ageDays = Math.max(0, Math.floor((now - Date.parse(record.occurredAt)) / DAY))
    const ageBasis = wonAgeByPipeline.get(pipeline)
    if (
      probability !== null &&
      ageBasis &&
      ageBasis.samples >= DEAL_FORECAST_LIMITS.minWonForAge
    ) {
      const { medianWonDays, p90WonDays } = ageBasis
      const multiplier = ageDays > p90WonDays ? 0.5 : ageDays > 2 * medianWonDays ? 0.75 : 1
      if (multiplier !== 1) {
        factors.push({ code: 'age', multiplier, ageDays, medianWonDays, p90WonDays })
        probability *= multiplier
      }
    }

    const channel = resolvedChannel(record)
    const channelTally = channel ? byChannel.get(key(pipeline, channel)) : undefined
    const pipelineTally = byPipeline.get(pipeline)
    if (
      probability !== null &&
      channel &&
      channelTally &&
      pipelineTally &&
      channelTally.closed >= DEAL_FORECAST_LIMITS.minChannelClosed
    ) {
      const rate = smoothed(channelTally.won, channelTally.closed)
      const base = smoothed(pipelineTally.won, pipelineTally.closed)
      const multiplier = round2(Math.min(1.5, Math.max(0.5, rate / base)))
      if (multiplier !== 1) {
        factors.push({
          code: 'channel',
          multiplier,
          channel,
          rate: round2(rate),
          closed: channelTally.closed,
        })
        probability *= multiplier
      }
    }

    if (probability !== null && movedBack(record)) {
      factors.push({ code: 'moved_back', multiplier: 0.8 })
      probability *= 0.8
    }

    if (probability !== null) probability = round2(Math.min(0.99, Math.max(0.01, probability)))
    const hasResolvedValue = input.resolvedValues?.has(record.id) ?? false
    const resolvedValue = input.resolvedValues?.get(record.id)
    const value = hasResolvedValue ? resolvedValue?.value : record.attributes.expectedValue
    if (value && value.currency !== input.baseCurrency) limitations.add('CURRENCY_MISMATCH')
    const amountMinor = value && value.currency === input.baseCurrency ? value.amountMinor : null
    const expectedMinor =
      probability !== null && amountMinor !== null ? Math.round(amountMinor * probability) : null
    const source = connections.get(record.connectionId)!
    const trust: ForecastTrust =
      expectedMinor === null
        ? 'UNAVAILABLE'
        : isConnectionDegrading(source.health.status) || resolvedValue?.degrading
          ? 'DEGRADED'
          : 'ESTIMATED'
    return {
      recordId: record.id,
      label: record.attributes.displayLabel ?? null,
      connectionId: record.connectionId,
      connectionName: connections.get(record.connectionId)!.displayName,
      pipelineId: stage.pipelineId,
      stageId: stage.stageId,
      stageName: info.stageName,
      category: info.category,
      probability,
      amountMinor,
      expectedMinor,
      trust,
      ageDays,
      factors,
    }
  })

  const byCategory = Object.fromEntries(
    FORECAST_CATEGORIES.map((category) => {
      const rows = items.filter((item) => item.category === category)
      const known = rows.filter((item) => item.amountMinor !== null)
      return [
        category,
        {
          deals: rows.length,
          amountMinor: known.length
            ? known.reduce((sum, item) => sum + item.amountMinor!, 0)
            : null,
        },
      ]
    }),
  ) as DealForecast['totals']['byCategory']
  const weighted = items.filter((item) => item.expectedMinor !== null)
  const withoutProbability = items.filter((item) => item.probability === null).length
  const withoutAmount = items.filter((item) => item.amountMinor === null).length
  if (withoutProbability > 0) limitations.add('NOT_ENOUGH_HISTORY')
  if (withoutAmount > 0) limitations.add('AMOUNT_UNKNOWN')

  const closedBySource = new Map<string, number>()
  for (const record of closed)
    closedBySource.set(record.connectionId, (closedBySource.get(record.connectionId) ?? 0) + 1)

  return {
    version: 1,
    currency: input.baseCurrency,
    revenueType: 'EXPECTED_REVENUE',
    totals: {
      openDeals: items.length,
      weightedMinor: weighted.length
        ? weighted.reduce((sum, item) => sum + item.expectedMinor!, 0)
        : null,
      weightedTrust: !weighted.length
        ? 'UNAVAILABLE'
        : weighted.length < items.length || weighted.some((item) => item.trust === 'DEGRADED')
          ? 'DEGRADED'
          : 'ESTIMATED',
      byCategory,
      withoutProbability,
      withoutAmount,
    },
    stages: [...stageInfo.values()].sort(
      (a, b) =>
        a.connectionId.localeCompare(b.connectionId) ||
        a.pipelineId.localeCompare(b.pipelineId) ||
        (b.winRate ?? -1) - (a.winRate ?? -1),
    ),
    items: items
      .sort(
        (a, b) =>
          (b.expectedMinor ?? -1) - (a.expectedMinor ?? -1) || a.recordId.localeCompare(b.recordId),
      )
      .slice(0, DEAL_FORECAST_LIMITS.maxItems),
    limitations: [...limitations].sort(),
    sources: [...new Set(open.map((record) => record.connectionId))]
      .map((id) => ({
        connectionId: id,
        name: connections.get(id)!.displayName,
        closedDeals: closedBySource.get(id) ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    calculatedAt: input.now.toISOString(),
  }
}

/**
 * One deal mirrored in several linked sources is forecast once. The authoritative outcome state
 * decides whether it is open at all; when it is open, scoring is handed to an eligible funnel copy.
 * If no member is allowed to provide outcome state, the whole cluster is unavailable for forecast.
 */
export function linkedDuplicates(
  graph: IdentityGraph,
  policy: SourceAuthorityPolicy,
  eligibleConnectionIds?: ReadonlySet<string>,
): Set<string> {
  const dropped = new Set<string>()
  for (const cluster of graph.clusters) {
    const known = cluster.members.filter((member) => member.state && member.state !== 'unknown')
    const authoritative = pickAuthoritative(policy, 'outcome_state', known)
    if (!authoritative) {
      for (const member of cluster.members) dropped.add(member.id)
      continue
    }
    if (cluster.members.length < 2) continue

    let kept = authoritative
    if (OPEN.has(authoritative.state)) {
      const eligible = cluster.members.filter(
        (member) =>
          OPEN.has(member.state) &&
          member.attributes.funnelStage &&
          (!eligibleConnectionIds || eligibleConnectionIds.has(member.connectionId)),
      )
      kept =
        pickAuthoritative(policy, 'outcome_state', eligible) ??
        [...eligible].sort((a, b) => a.id.localeCompare(b.id))[0] ??
        authoritative
    }
    for (const member of cluster.members) if (member.id !== kept.id) dropped.add(member.id)
  }
  return dropped
}

export async function dealForecastWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date },
): Promise<DealForecast> {
  const [workspace, connections, allRecords, linkRules, decisions, stored] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
    repo.listLinkRules(),
    repo.listPaymentDecisions(),
    repo.getAuthority(),
  ])
  const policy = stored ?? policyFromSuggestions(repo.workspaceId, suggestAuthority(connections))
  const identityConnections = connections.filter(
    (connection) => connection.health.status !== 'disconnected',
  )
  // Outcome-bearing sources such as ERP/orders must still resolve identity and authority even when
  // they do not expose CRM opportunities themselves. Only CRM/sales/opportunity sources are scored.
  const identityIds = new Set(identityConnections.map((connection) => connection.id))
  const identityRecords = allRecords.filter((record) => identityIds.has(record.connectionId))
  const forecastConnections = identityConnections.filter(
    (connection) =>
      connection.capabilities.opportunities ||
      connection.category === 'crm' ||
      connection.category === 'sales',
  )
  const forecastIds = new Set(forecastConnections.map((connection) => connection.id))
  const records = identityRecords.filter((record) => forecastIds.has(record.connectionId))
  const graph = buildIdentityGraph(identityRecords, linkRules, options.now.toISOString(), decisions)
  const attribution = attribute(graph)
  const connectionById = new Map(identityConnections.map((connection) => [connection.id, connection]))
  const resolvedValues = new Map<string, ResolvedForecastValue>()
  const resolvedChannels = new Map<string, string>()
  for (const cluster of graph.clusters) {
    const valued = cluster.members.filter((member) => member.attributes.expectedValue)
    const valueWinner = pickAuthoritative(policy, 'expected_value', valued)
    const valueResolution: ResolvedForecastValue = valueWinner
      ? {
          value: valueWinner.attributes.expectedValue!,
          degrading: isConnectionDegrading(connectionById.get(valueWinner.connectionId)!.health.status),
        }
      : null
    const attributed = attribution.byCluster.get(cluster.id)
    const attributedSource =
      attributed && attributed.attributionClass !== 'UNATTRIBUTED'
        ? attributed.channel.source.trim().toLowerCase()
        : ''
    for (const member of cluster.members) {
      resolvedValues.set(member.id, valueResolution)
      if (attributedSource) resolvedChannels.set(member.id, attributedSource)
    }
  }
  return forecastDeals({
    records,
    connections: forecastConnections,
    baseCurrency: workspace.baseCurrency,
    now: options.now,
    duplicates: linkedDuplicates(graph, policy, forecastIds),
    resolvedValues,
    resolvedChannels,
  })
}
