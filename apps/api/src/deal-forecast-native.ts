import type { CrmStore } from '@aera/db'
import {
  CRM_FORECAST_CATEGORIES,
  type CrmAuditEvent,
  type CrmDeal,
  type CrmForecastCategory,
  type CrmJsonValue,
  type CrmPipeline,
  type CrmStage,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import {
  DEAL_FORECAST_LIMITS,
  FORECAST_CATEGORIES,
  dealForecastWorkspace,
  type DealForecast,
  type DealForecastFactor,
  type ForecastCategory,
  type ForecastTrust,
} from '@aera/semantic-layer'

const DAY = 86_400_000
const NATIVE_CONNECTION_ID = 'aera_crm'
const NATIVE_CONNECTION_NAME = 'AERA CRM'
const MAX_DEAL_PAGES = 100
const MAX_AUDIT_PAGES = 100
const AUDIT_BATCH = 100

export type DealForecastCategorySource = 'historical_win_rate' | 'crm_stage'
export type DealForecastProbabilitySource =
  | 'historical_stage'
  | 'historical_pipeline'
  | 'crm_stage'
  | 'native_pipeline_history'
  | 'unavailable'

export type NativeDealForecastFactor =
  | {
      code: 'crm_stage_probability'
      multiplier: null
      probability: number
      configuredPercent: number
    }
  | DealForecastFactor

export type DealForecastV2Item = Omit<DealForecast['items'][number], 'category' | 'factors'> & {
  origin: 'connected_crm' | 'aera_crm'
  category: ForecastCategory | null
  categorySource: DealForecastCategorySource
  probabilitySource: DealForecastProbabilitySource
  factors: Array<DealForecastFactor | NativeDealForecastFactor>
}

export type DealForecastV2Stage = {
  origin: 'connected_crm' | 'aera_crm'
  connectionId: string
  pipelineId: string
  pipelineName: string | null
  stageId: string
  stageName: string
  category: ForecastCategory | null
  categorySource: DealForecastCategorySource
  configuredProbability: number | null
  probabilitySource: DealForecastProbabilitySource
  historicalWinRate: number | null
  historicalClosed: number
}

export type DealForecastV2Limitation =
  | DealForecast['limitations'][number]
  | 'NATIVE_STAGE_PROBABILITY_UNSET'
  | 'NATIVE_STAGE_CATEGORY_INVALID'
  | 'NATIVE_DEAL_SCAN_LIMIT'
  | 'NATIVE_AUDIT_SCAN_LIMIT'

export type DealForecastV2 = {
  version: 2
  currency: string
  revenueType: 'EXPECTED_REVENUE'
  totals: DealForecast['totals'] & { withoutCategory: number }
  stages: DealForecastV2Stage[]
  items: DealForecastV2Item[]
  limitations: DealForecastV2Limitation[]
  sources: Array<{
    connectionId: string
    name: string
    closedDeals: number
    origin: 'connected_crm' | 'aera_crm'
  }>
  calculatedAt: string
}

type Tally = { won: number; closed: number }

type NativeForecastInput = {
  deals: readonly CrmDeal[]
  stages: readonly CrmStage[]
  pipelines: readonly CrmPipeline[]
  audits: readonly CrmAuditEvent[]
  baseCurrency: string
  now: Date
  dealScanLimited?: boolean
  auditScanLimited?: boolean
}

type NativeForecast = {
  totals: DealForecastV2['totals']
  stages: DealForecastV2Stage[]
  items: DealForecastV2Item[]
  limitations: Set<DealForecastV2Limitation>
  source: DealForecastV2['sources'][number]
}

const key = (...parts: string[]) => parts.join('\u0000')
const round2 = (value: number) => Math.round(value * 100) / 100
const smoothed = (won: number, closed: number) => (won + 1) / (closed + 2)

function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!
}

function tally(map: Map<string, Tally>, at: string, won: boolean) {
  const row = map.get(at) ?? { won: 0, closed: 0 }
  row.closed += 1
  if (won) row.won += 1
  map.set(at, row)
}

function openForecastCategory(category: CrmForecastCategory): ForecastCategory | null {
  return (FORECAST_CATEGORIES as readonly string[]).includes(category)
    ? (category as ForecastCategory)
    : null
}

function channelOf(deal: CrmDeal): string | null {
  const value = deal.properties['utm_source']
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null
}

function jsonString(value: CrmJsonValue | undefined): string | null {
  return typeof value === 'string' && value ? value : null
}

function movedBack(
  dealId: string,
  audits: readonly CrmAuditEvent[],
  stages: ReadonlyMap<string, CrmStage>,
): boolean {
  for (const event of audits) {
    if (event.objectType !== 'deal' || event.objectId !== dealId || event.action !== 'stage_changed')
      continue
    const beforePipeline = jsonString(event.before?.['pipelineId'])
    const afterPipeline = jsonString(event.after?.['pipelineId'])
    const beforeStage = jsonString(event.before?.['stageId'])
    const afterStage = jsonString(event.after?.['stageId'])
    if (!beforePipeline || !afterPipeline || beforePipeline !== afterPipeline || !beforeStage || !afterStage)
      continue
    const from = stages.get(beforeStage)
    const to = stages.get(afterStage)
    if (from && to && from.pipelineId === to.pipelineId && to.position < from.position) return true
  }
  return false
}

function blankCategoryTotals(): DealForecast['totals']['byCategory'] {
  return Object.fromEntries(
    FORECAST_CATEGORIES.map((category) => [category, { deals: 0, amountMinor: null }]),
  ) as DealForecast['totals']['byCategory']
}

function categoryTotals(items: readonly DealForecastV2Item[]): DealForecast['totals']['byCategory'] {
  const out = blankCategoryTotals()
  for (const category of FORECAST_CATEGORIES) {
    const rows = items.filter((item) => item.category === category)
    const known = rows.filter((item) => item.amountMinor !== null)
    out[category] = {
      deals: rows.length,
      amountMinor: known.length ? known.reduce((sum, item) => sum + item.amountMinor!, 0) : null,
    }
  }
  return out
}

export function forecastNativeDeals(input: NativeForecastInput): NativeForecast {
  const now = input.now.getTime()
  const stageById = new Map(input.stages.map((stage) => [stage.id, stage]))
  const pipelineById = new Map(input.pipelines.map((pipeline) => [pipeline.id, pipeline]))
  const limitations = new Set<DealForecastV2Limitation>()
  if (input.dealScanLimited) limitations.add('NATIVE_DEAL_SCAN_LIMIT')
  if (input.auditScanLimited) limitations.add('NATIVE_AUDIT_SCAN_LIMIT')

  const liveDeals = input.deals.filter((deal) => !deal.deletedAt && stageById.has(deal.stageId))
  const closed = liveDeals.filter((deal) => {
    const stage = stageById.get(deal.stageId)!
    if (stage.kind !== 'won' && stage.kind !== 'lost') return false
    if (!deal.closedAt) return true
    const at = Date.parse(deal.closedAt)
    return Number.isFinite(at) && at <= now && at > now - DEAL_FORECAST_LIMITS.historyDays * DAY
  })
  const open = liveDeals.filter((deal) => stageById.get(deal.stageId)!.kind === 'open')

  const byPipeline = new Map<string, Tally>()
  const byChannel = new Map<string, Tally>()
  const wonDays = new Map<string, number[]>()
  for (const deal of closed) {
    const stage = stageById.get(deal.stageId)!
    const won = stage.kind === 'won'
    tally(byPipeline, deal.pipelineId, won)
    const channel = channelOf(deal)
    if (channel) tally(byChannel, key(deal.pipelineId, channel), won)
    if (won && deal.closedAt) {
      const days = (Date.parse(deal.closedAt) - Date.parse(deal.createdAt)) / DAY
      if (Number.isFinite(days) && days >= 0)
        wonDays.set(deal.pipelineId, [...(wonDays.get(deal.pipelineId) ?? []), days])
    }
  }

  const wonAge = new Map(
    [...wonDays.entries()].map(([pipelineId, days]) => [
      pipelineId,
      {
        samples: days.length,
        medianWonDays: Math.round(percentile(days, 0.5)),
        p90WonDays: Math.round(percentile(days, 0.9)),
      },
    ]),
  )

  const stages: DealForecastV2Stage[] = input.stages
    .filter((stage) => stage.kind === 'open')
    .map((stage) => {
      const category = openForecastCategory(stage.forecastCategory)
      if (category === null) limitations.add('NATIVE_STAGE_CATEGORY_INVALID')
      const history = byPipeline.get(stage.pipelineId)
      const historicalWinRate =
        history && history.closed >= DEAL_FORECAST_LIMITS.minClosed
          ? round2(smoothed(history.won, history.closed))
          : null
      const probabilitySource: DealForecastProbabilitySource =
        stage.probability !== null
          ? 'crm_stage'
          : historicalWinRate !== null
            ? 'native_pipeline_history'
            : 'unavailable'
      if (stage.probability === null && historicalWinRate === null)
        limitations.add('NATIVE_STAGE_PROBABILITY_UNSET')
      return {
        origin: 'aera_crm' as const,
        connectionId: NATIVE_CONNECTION_ID,
        pipelineId: stage.pipelineId,
        pipelineName: pipelineById.get(stage.pipelineId)?.name ?? null,
        stageId: stage.id,
        stageName: stage.name,
        category,
        categorySource: 'crm_stage' as const,
        configuredProbability: stage.probability === null ? null : round2(stage.probability / 100),
        probabilitySource,
        historicalWinRate,
        historicalClosed: history?.closed ?? 0,
      }
    })

  const infoByStage = new Map(stages.map((stage) => [stage.stageId, stage]))
  const items: DealForecastV2Item[] = open.map((deal) => {
    const stage = stageById.get(deal.stageId)!
    const info = infoByStage.get(stage.id)!
    const pipelineTally = byPipeline.get(deal.pipelineId)
    const factors: Array<DealForecastFactor | NativeDealForecastFactor> = []
    let probability: number | null = null

    if (stage.probability !== null) {
      probability = round2(stage.probability / 100)
      factors.push({
        code: 'crm_stage_probability',
        multiplier: null,
        probability,
        configuredPercent: stage.probability,
      })
    } else if (pipelineTally && pipelineTally.closed >= DEAL_FORECAST_LIMITS.minClosed) {
      probability = round2(smoothed(pipelineTally.won, pipelineTally.closed))
      factors.push({
        code: 'pipeline_win_rate',
        multiplier: null,
        rate: probability,
        closed: pipelineTally.closed,
        won: pipelineTally.won,
      })
    }

    const ageDays = Math.max(0, Math.floor((now - Date.parse(deal.createdAt)) / DAY))
    const ageBasis = wonAge.get(deal.pipelineId)
    if (probability !== null && ageBasis && ageBasis.samples >= DEAL_FORECAST_LIMITS.minWonForAge) {
      const { medianWonDays, p90WonDays } = ageBasis
      const multiplier = ageDays > p90WonDays ? 0.5 : ageDays > 2 * medianWonDays ? 0.75 : 1
      if (multiplier !== 1) {
        factors.push({ code: 'age', multiplier, ageDays, medianWonDays, p90WonDays })
        probability *= multiplier
      }
    }

    const channel = channelOf(deal)
    const channelTally = channel ? byChannel.get(key(deal.pipelineId, channel)) : undefined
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

    if (probability !== null && movedBack(deal.id, input.audits, stageById)) {
      factors.push({ code: 'moved_back', multiplier: 0.8 })
      probability *= 0.8
    }

    if (probability !== null) probability = round2(Math.min(0.99, Math.max(0.01, probability)))
    if (deal.currency !== input.baseCurrency) limitations.add('CURRENCY_MISMATCH')
    const amountMinor = deal.currency === input.baseCurrency ? deal.amountMinor : null
    if (amountMinor === null) limitations.add('AMOUNT_UNKNOWN')
    if (probability === null) limitations.add('NOT_ENOUGH_HISTORY')
    const expectedMinor =
      probability !== null && amountMinor !== null ? Math.round(amountMinor * probability) : null
    const trust: ForecastTrust = expectedMinor === null ? 'UNAVAILABLE' : 'ESTIMATED'

    return {
      recordId: deal.id,
      label: deal.name,
      connectionId: NATIVE_CONNECTION_ID,
      connectionName: NATIVE_CONNECTION_NAME,
      pipelineId: deal.pipelineId,
      stageId: deal.stageId,
      stageName: info.stageName,
      origin: 'aera_crm',
      category: info.category,
      categorySource: 'crm_stage',
      probabilitySource: info.probabilitySource,
      probability,
      amountMinor,
      expectedMinor,
      trust,
      ageDays,
      factors,
    }
  })

  const weighted = items.filter((item) => item.expectedMinor !== null)
  const totals: DealForecastV2['totals'] = {
    openDeals: items.length,
    weightedMinor: weighted.length
      ? weighted.reduce((sum, item) => sum + item.expectedMinor!, 0)
      : null,
    weightedTrust: !weighted.length
      ? 'UNAVAILABLE'
      : weighted.length < items.length
        ? 'DEGRADED'
        : 'ESTIMATED',
    byCategory: categoryTotals(items),
    withoutProbability: items.filter((item) => item.probability === null).length,
    withoutAmount: items.filter((item) => item.amountMinor === null).length,
    withoutCategory: items.filter((item) => item.category === null).length,
  }

  return {
    totals,
    stages,
    items,
    limitations,
    source: {
      connectionId: NATIVE_CONNECTION_ID,
      name: NATIVE_CONNECTION_NAME,
      closedDeals: closed.length,
      origin: 'aera_crm',
    },
  }
}

function externalItem(item: DealForecast['items'][number]): DealForecastV2Item {
  const probabilitySource: DealForecastProbabilitySource = item.factors.some(
    (factor) => factor.code === 'stage_win_rate',
  )
    ? 'historical_stage'
    : item.factors.some((factor) => factor.code === 'pipeline_win_rate')
      ? 'historical_pipeline'
      : 'unavailable'
  return {
    ...item,
    origin: 'connected_crm',
    categorySource: 'historical_win_rate',
    probabilitySource,
  }
}

function externalStage(stage: DealForecast['stages'][number]): DealForecastV2Stage {
  return {
    origin: 'connected_crm',
    connectionId: stage.connectionId,
    pipelineId: stage.pipelineId,
    pipelineName: null,
    stageId: stage.stageId,
    stageName: stage.stageName,
    category: stage.category,
    categorySource: 'historical_win_rate',
    configuredProbability: null,
    probabilitySource:
      stage.basis === 'stage'
        ? 'historical_stage'
        : stage.basis === 'pipeline'
          ? 'historical_pipeline'
          : 'unavailable',
    historicalWinRate: stage.winRate,
    historicalClosed: stage.closed,
  }
}

export function combineDealForecasts(
  external: DealForecast,
  native: NativeForecast,
): DealForecastV2 {
  const byCategory = blankCategoryTotals()
  for (const category of FORECAST_CATEGORIES) {
    const left = external.totals.byCategory[category]
    const right = native.totals.byCategory[category]
    const known = [left.amountMinor, right.amountMinor].filter(
      (value): value is number => value !== null,
    )
    byCategory[category] = {
      deals: left.deals + right.deals,
      amountMinor: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
    }
  }

  const weightedParts = [external.totals.weightedMinor, native.totals.weightedMinor].filter(
    (value): value is number => value !== null,
  )
  const openDeals = external.totals.openDeals + native.totals.openDeals
  const withoutProbability =
    external.totals.withoutProbability + native.totals.withoutProbability
  const withoutAmount = external.totals.withoutAmount + native.totals.withoutAmount
  const weightedTrust: ForecastTrust = !weightedParts.length
    ? 'UNAVAILABLE'
    : external.totals.weightedTrust === 'DEGRADED' ||
        native.totals.weightedTrust === 'DEGRADED' ||
        withoutProbability > 0 ||
        withoutAmount > 0
      ? 'DEGRADED'
      : 'ESTIMATED'

  const items = [...external.items.map(externalItem), ...native.items]
    .sort(
      (a, b) =>
        (b.expectedMinor ?? -1) - (a.expectedMinor ?? -1) ||
        a.connectionName.localeCompare(b.connectionName) ||
        a.recordId.localeCompare(b.recordId),
    )
    .slice(0, DEAL_FORECAST_LIMITS.maxItems)

  return {
    version: 2,
    currency: external.currency,
    revenueType: 'EXPECTED_REVENUE',
    totals: {
      openDeals,
      weightedMinor: weightedParts.length
        ? weightedParts.reduce((sum, value) => sum + value, 0)
        : null,
      weightedTrust,
      byCategory,
      withoutProbability,
      withoutAmount,
      withoutCategory: native.totals.withoutCategory,
    },
    stages: [...external.stages.map(externalStage), ...native.stages].sort(
      (a, b) =>
        a.connectionId.localeCompare(b.connectionId) ||
        a.pipelineId.localeCompare(b.pipelineId) ||
        a.stageName.localeCompare(b.stageName),
    ),
    items,
    limitations: [...new Set<DealForecastV2Limitation>([...external.limitations, ...native.limitations])].sort(),
    sources: [
      ...external.sources.map((source) => ({ ...source, origin: 'connected_crm' as const })),
      native.source,
    ],
    calculatedAt: external.calculatedAt,
  }
}

async function listNativeDeals(
  crm: CrmStore,
  workspaceId: string,
  ownerUserIds?: readonly string[],
): Promise<{ deals: CrmDeal[]; limited: boolean }> {
  const deals: CrmDeal[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_DEAL_PAGES; page += 1) {
    const result = await crm.listRecords(workspaceId, 'deal', {
      sort: 'updatedAt',
      direction: 'asc',
      limit: 100,
      deleted: 'exclude',
      ...(ownerUserIds ? { ownerUserIds } : {}),
      ...(cursor ? { cursor } : {}),
    })
    for (const record of result.items) if (record.objectType === 'deal') deals.push(record)
    if (!result.nextCursor) return { deals, limited: false }
    cursor = result.nextCursor
  }
  return { deals, limited: Boolean(cursor) }
}

async function listNativeAudits(
  crm: CrmStore,
  workspaceId: string,
  dealIds: readonly string[],
): Promise<{ audits: CrmAuditEvent[]; limited: boolean }> {
  const audits: CrmAuditEvent[] = []
  let limited = false
  for (let start = 0; start < dealIds.length; start += AUDIT_BATCH) {
    const ids = dealIds.slice(start, start + AUDIT_BATCH)
    let cursor: string | undefined
    for (let page = 0; page < MAX_AUDIT_PAGES; page += 1) {
      const result = await crm.listAudit(workspaceId, {
        refs: ids.map((objectId) => ({ objectType: 'deal', objectId })),
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      audits.push(...result.items.filter((event) => event.action === 'stage_changed'))
      if (!result.nextCursor) {
        cursor = undefined
        break
      }
      cursor = result.nextCursor
    }
    if (cursor) limited = true
  }
  return { audits, limited }
}

export async function dealForecastV2Workspace(
  repo: WorkspaceRepository,
  crm: CrmStore,
  options: { now: Date; nativeOwnerUserIds?: readonly string[] },
): Promise<DealForecastV2> {
  const [external, workspace, pipelines, stages, nativeRows] = await Promise.all([
    dealForecastWorkspace(repo, { now: options.now }),
    repo.getWorkspace(),
    crm.listPipelines(repo.workspaceId),
    crm.listStages(repo.workspaceId),
    listNativeDeals(crm, repo.workspaceId, options.nativeOwnerUserIds),
  ])
  const openIds = nativeRows.deals
    .filter((deal) => stages.find((stage) => stage.id === deal.stageId)?.kind === 'open')
    .map((deal) => deal.id)
  const auditRows = await listNativeAudits(crm, repo.workspaceId, openIds)
  const native = forecastNativeDeals({
    deals: nativeRows.deals,
    stages,
    pipelines,
    audits: auditRows.audits,
    baseCurrency: workspace.baseCurrency,
    now: options.now,
    dealScanLimited: nativeRows.limited,
    auditScanLimited: auditRows.limited,
  })
  return combineDealForecasts(external, native)
}

export const AERA_CRM_FORECAST_SOURCE = {
  connectionId: NATIVE_CONNECTION_ID,
  name: NATIVE_CONNECTION_NAME,
  supportedCategories: CRM_FORECAST_CATEGORIES,
} as const
