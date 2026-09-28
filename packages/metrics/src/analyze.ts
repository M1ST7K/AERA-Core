import {
  DIRECT_CHANNEL,
  UNATTRIBUTED_CHANNEL,
  channelOfSession,
  isAttributed,
  type AttributionIndex,
} from '@aera/attribution'
import {
  isConnectionDegrading,
  isInPeriod,
  type CanonicalRecord,
  type Connection,
  type MetricProvenance,
  type MetricResult,
  type MetricUnavailableReason,
  type MetricUnit,
  type OutcomeState,
  type Period,
  type RevenueType,
  type SourceAuthorityPolicy,
  type TrustClass,
  type Workspace,
} from '@aera/domain'
import type { IdentityGraph } from '@aera/identity'
import { resolve, type Resolution, type ResolvedOutcome } from './resolve'

export const CALCULATION_VERSION = 1
/** A connection whose last successful sync is older than this makes its metrics DEGRADED. */
export const STALE_AFTER_SECONDS = 60 * 60
/** Share of outcomes with unmapped native states above which outcome metrics are DEGRADED. */
export const UNMAPPED_DEGRADE_SHARE = 0.05

export const METRIC_KEYS = [
  'sessions',
  'new_intents',
  'leads',
  'qualified_leads',
  'committed_outcomes',
  'completed_outcomes',
  'cancelled_outcomes',
  'lost_outcomes',
  'verified_paid_revenue',
  'refunded_revenue',
  'net_verified_revenue',
  'expected_revenue',
  'committed_revenue',
  'attributed_verified_revenue',
  'repeat_customer_rate',
  'customers',
  'avg_verified_revenue_per_completed',
  'lead_to_committed_rate',
  'committed_to_completed_rate',
  'lead_to_completed_rate',
  'cancellation_rate',
  'outcome_attribution_coverage',
  'revenue_attribution_coverage',
  'ad_spend',
  'impressions',
  'clicks',
  'ctr',
  'cpc',
  'cpm',
  'conversions',
  'cpa',
  'conversion_value',
  'roas',
] as const
export type MetricKey = (typeof METRIC_KEYS)[number]

export type AnalysisInput = {
  workspace: Workspace
  connections: Connection[]
  policy: SourceAuthorityPolicy
  records: CanonicalRecord[]
  graph: IdentityGraph
  attribution: AttributionIndex
  /** Metric keys explicitly degraded by open high/critical data-quality issues. */
  degradedMetricKeys: ReadonlySet<string>
  now: Date
}

const hasOutcomes = (c: Connection) =>
  c.capabilities.opportunities || c.capabilities.bookings || c.capabilities.orders
const COMMITTED_OR_BEYOND: ReadonlySet<OutcomeState> = new Set([
  'committed',
  'completed',
  'refunded',
])
const OPEN: ReadonlySet<OutcomeState> = new Set(['created', 'qualified', 'committed'])

type Contributors = { connections: Connection[]; capability: string; sourceEntity: string }

export type FunnelStage = {
  key: 'sessions' | 'intents' | 'committed' | 'completed' | 'paid'
  value: number | null
  conversionFromPrevious: number | null
  trust: TrustClass
}

export type SourceRow = {
  channel: string
  sessions: number | null
  intents: number
  committed: number
  completed: number
  /** Verified paid revenue linked to this channel. For the unattributed row: verified but not attributed. */
  verifiedRevenue: number | null
  attributed: boolean
  leadToCompletedRate: number | null
  revenuePerCompleted: number | null
}

export type DailySourceRow = SourceRow & { date: string }

export type RevenueBreakdown = {
  daily: Array<{ date: string; verifiedPaid: number; refunded: number }>
  byConnection: Array<{ connectionId: string; verifiedPaid: number }>
  byProduct: Array<{ label: string; verifiedPaid: number }>
}

export type Analysis = {
  period: Period
  metrics: Record<MetricKey, MetricResult>
  funnel: FunnelStage[]
  sources: SourceRow[]
  /** Daily channel rows retained for evidence-backed funnel/channel correlation. */
  sourceDaily: DailySourceRow[]
  revenue: RevenueBreakdown
  resolution: Resolution
  unmappedOutcomeShare: number
  unmatchedPaymentCount: number
}

export function analyze(input: AnalysisInput, period: Period): Analysis {
  const { workspace, connections, graph, now } = input
  const resolution = resolve(workspace, input.policy, graph, input.attribution, now)
  const calculatedAt = now.toISOString()
  const business = connections.filter((c) => c.kind === 'business')
  const recordsByConnection = new Map<string, number>()
  for (const r of input.records)
    recordsByConnection.set(r.connectionId, (recordsByConnection.get(r.connectionId) ?? 0) + 1)

  const inPeriod = (iso: string) => isInPeriod(iso, period)
  const outcomes = resolution.outcomes.filter((o) => inPeriod(o.cluster.occurredAt))
  const byState = (states: ReadonlySet<OutcomeState> | OutcomeState) =>
    outcomes.filter((o) => (typeof states === 'string' ? o.state === states : states.has(o.state)))
  const unmappedOutcomeShare = outcomes.length ? byState('unknown').length / outcomes.length : 0

  const contributors = (
    predicate: (c: Connection) => boolean,
    capability: string,
    sourceEntity: string,
  ): Contributors => ({
    connections: connections.filter(predicate),
    capability,
    sourceEntity,
  })

  const freshnessOf = (list: Connection[]) => {
    const times = list
      .map((c) => c.health.lastIncrementalSyncAt ?? c.health.lastWebhookAt)
      .filter((t): t is string => !!t)
    if (times.length === 0) return null
    const oldest = times.reduce((min, t) => (t < min ? t : min))
    return Math.max(0, Math.round((now.getTime() - Date.parse(oldest)) / 1000))
  }

  const isStale = (c: Connection) => {
    const last = c.health.lastIncrementalSyncAt ?? c.health.lastWebhookAt
    return !last || now.getTime() - Date.parse(last) > STALE_AFTER_SECONDS * 1000
  }

  const metric = (
    key: MetricKey,
    unit: MetricUnit,
    sources: Contributors[],
    baseTrust: TrustClass,
    compute: () => number | null,
    extra: {
      revenueType?: RevenueType
      coverage?: number
      outcomeBased?: boolean
      secondary?: Contributors[]
      unavailableReason?: MetricUnavailableReason
    } = {},
  ): MetricResult => {
    const primary = sources.flatMap((s) => s.connections)
    const provenance: MetricProvenance[] = [
      ...sources.flatMap((s) =>
        s.connections.map((c) => ({
          connectionId: c.id,
          capability: s.capability,
          sourceEntity: s.sourceEntity,
          role: 'authoritative' as const,
        })),
      ),
      ...(extra.secondary ?? []).flatMap((s) =>
        s.connections
          .filter((c) => !primary.includes(c))
          .map((c) => ({
            connectionId: c.id,
            capability: s.capability,
            sourceEntity: s.sourceEntity,
            role: 'secondary_validation' as const,
          })),
      ),
    ]
    const base = {
      key,
      unit,
      ...(unit === 'money' ? { currency: workspace.baseCurrency } : {}),
      ...(extra.revenueType ? { revenueType: extra.revenueType } : {}),
      provenance,
      calculatedAt,
      calculationVersion: CALCULATION_VERSION,
    }
    const missingSource = sources.find((s) => s.connections.length === 0)
    if (missingSource) {
      const reason: MetricUnavailableReason =
        business.length === 0 ? 'SOURCE_NOT_CONNECTED' : 'CAPABILITY_MISSING'
      return {
        ...base,
        value: null,
        trust: 'UNAVAILABLE',
        availability: 'unavailable',
        unavailableReason: reason,
        dataFreshnessSeconds: null,
      }
    }
    const neverSynced = primary.every(
      (c) => !recordsByConnection.get(c.id) && !c.health.lastIncrementalSyncAt,
    )
    if (neverSynced) {
      return {
        ...base,
        value: null,
        trust: 'UNAVAILABLE',
        availability: 'unavailable',
        unavailableReason: 'AWAITING_FIRST_SYNC',
        dataFreshnessSeconds: null,
      }
    }
    const value = compute()
    const degraded =
      primary.some((c) => isConnectionDegrading(c.health.status) || isStale(c)) ||
      input.degradedMetricKeys.has(key) ||
      (extra.outcomeBased === true && unmappedOutcomeShare > UNMAPPED_DEGRADE_SHARE) ||
      (unit === 'money' &&
        extra.revenueType !== 'EXPECTED_REVENUE' &&
        resolution.currencyMismatches.some((r) => inPeriod(r.occurredAt)))
    if (value === null) {
      return {
        ...base,
        value: null,
        trust: 'UNAVAILABLE',
        availability: 'unavailable',
        unavailableReason: extra.unavailableReason ?? 'INSUFFICIENT_DATA',
        dataFreshnessSeconds: freshnessOf(primary),
      }
    }
    return {
      ...base,
      value,
      trust: degraded ? 'DEGRADED' : baseTrust,
      availability: degraded ? 'degraded' : 'available',
      ...(extra.coverage !== undefined ? { coverage: extra.coverage } : {}),
      dataFreshnessSeconds: freshnessOf(primary),
    }
  }

  const tracking = contributors((c) => c.capabilities.webSessions, 'webSessions', 'web_session')
  const leadSources = contributors((c) => c.capabilities.leads, 'leads', 'lead')
  const outcomeSources = contributors(hasOutcomes, 'outcomes', 'outcome')
  const paidSources = contributors(
    (c) =>
      c.capabilities.payments &&
      c.capabilities.verifiedRevenue &&
      input.policy.order.paid_revenue.includes(c.id),
    'payments',
    'payment',
  )
  const expectedSources = contributors(
    (c) => c.capabilities.expectedValue && input.policy.order.expected_value.includes(c.id),
    'expectedValue',
    'outcome',
  )
  const customerSources = contributors((c) => c.capabilities.customers, 'customers', 'customer')
  const intentSources = contributors(
    (c) => c.capabilities.leads || hasOutcomes(c),
    'leads',
    'lead_or_outcome',
  )
  const adSources = contributors(
    (c) => c.capabilities.advertisingPerformance,
    'advertisingPerformance',
    'ad_performance',
  )

  const sum = (values: Array<number | null>) => values.reduce<number>((s, v) => s + (v ?? 0), 0)
  const ratio = (a: number, b: number) => (b === 0 ? null : a / b)

  const payments = resolution.payments.filter((p) => inPeriod(p.record.occurredAt))
  const refunds = resolution.refunds.filter((p) => inPeriod(p.record.occurredAt))
  const verifiedPaid = sum(payments.map((p) => p.amountBase))
  const refunded = sum(refunds.map((p) => p.amountBase))
  const attributedPaid = sum(
    payments.filter((p) => isAttributed(p.attribution)).map((p) => p.amountBase),
  )

  const leads = input.records.filter(
    (r) => r.canonicalType === 'lead' && !r.deleted && inPeriod(r.occurredAt),
  )
  const intentsWithoutLead = outcomes.filter((o) => o.cluster.leadIds.length === 0)
  const intents = leads.length + intentsWithoutLead.length
  const qualified = leads.filter(
    (l) => l.state && ['qualified', 'committed', 'completed'].includes(l.state),
  ).length
  const committed = byState(COMMITTED_OR_BEYOND).length
  const completed = byState('completed')
  const cancelled = byState('cancelled').length
  const lost = byState('lost').length
  const completedAttributed = completed.filter((o) => isAttributed(o.attribution)).length
  const sessions = input.records.filter(
    (r) => r.canonicalType === 'web_session' && !r.deleted && inPeriod(r.occurredAt),
  )
  const adPerformance = input.records.filter(
    (r) => r.canonicalType === 'ad_performance' && !r.deleted && inPeriod(r.occurredAt),
  )
  const adMoneyComplete = adPerformance.every((record) => record.attributes.spend !== undefined)
  const adSpendCurrencyCompatible =
    adMoneyComplete &&
    adPerformance.every((record) => record.attributes.spend?.currency === workspace.baseCurrency)
  const adSpend =
    adMoneyComplete && adSpendCurrencyCompatible
      ? sum(adPerformance.map((record) => record.attributes.spend?.amountMinor ?? null))
      : null
  const adImpressions = sum(adPerformance.map((record) => record.attributes.impressions ?? 0))
  const adClicks = sum(adPerformance.map((record) => record.attributes.clicks ?? 0))
  const adConversions = sum(adPerformance.map((record) => record.attributes.conversions ?? 0))
  const conversionValueObserved = adPerformance.some(
    (record) => record.attributes.conversionValue !== undefined,
  )
  const conversionValueCurrencyCompatible = adPerformance.every(
    (record) =>
      record.attributes.conversionValue === undefined ||
      record.attributes.conversionValue.currency === workspace.baseCurrency,
  )
  const adConversionValue =
    conversionValueObserved && conversionValueCurrencyCompatible
      ? sum(adPerformance.map((record) => record.attributes.conversionValue?.amountMinor ?? 0))
      : null
  const adSpendUnavailableReason: MetricUnavailableReason | undefined =
    adMoneyComplete && !adSpendCurrencyCompatible ? 'CURRENCY_CONVERSION_REQUIRED' : undefined
  const conversionValueUnavailableReason: MetricUnavailableReason | undefined =
    conversionValueObserved && !conversionValueCurrencyCompatible
      ? 'CURRENCY_CONVERSION_REQUIRED'
      : undefined

  const repeatRate = () => {
    const completedAllTime = resolution.outcomes.filter((o) => o.state === 'completed')
    const countByCustomer = new Map<string, number>()
    for (const o of completedAllTime)
      for (const c of o.cluster.customerIds)
        countByCustomer.set(c, (countByCustomer.get(c) ?? 0) + 1)
    const active = new Set(completed.flatMap((o) => o.cluster.customerIds))
    if (active.size === 0) return null
    return [...active].filter((c) => (countByCustomer.get(c) ?? 0) >= 2).length / active.size
  }

  const verifiedTotal = verifiedPaid
  const metrics: Record<MetricKey, MetricResult> = {
    sessions: metric('sessions', 'count', [tracking], 'OBSERVED', () => sessions.length),
    new_intents: metric('new_intents', 'count', [intentSources], 'VERIFIED', () => intents, {
      outcomeBased: true,
    }),
    leads: metric('leads', 'count', [leadSources], 'VERIFIED', () => leads.length),
    qualified_leads: metric('qualified_leads', 'count', [leadSources], 'VERIFIED', () => qualified),
    committed_outcomes: metric(
      'committed_outcomes',
      'count',
      [outcomeSources],
      'VERIFIED',
      () => committed,
      { outcomeBased: true },
    ),
    completed_outcomes: metric(
      'completed_outcomes',
      'count',
      [outcomeSources],
      'VERIFIED',
      () => completed.length,
      {
        outcomeBased: true,
        secondary: [paidSources],
      },
    ),
    cancelled_outcomes: metric(
      'cancelled_outcomes',
      'count',
      [outcomeSources],
      'VERIFIED',
      () => cancelled,
      { outcomeBased: true },
    ),
    lost_outcomes: metric('lost_outcomes', 'count', [outcomeSources], 'VERIFIED', () => lost, {
      outcomeBased: true,
    }),
    verified_paid_revenue: metric(
      'verified_paid_revenue',
      'money',
      [paidSources],
      'VERIFIED',
      () => verifiedPaid,
      {
        revenueType: 'VERIFIED_PAID_REVENUE',
        secondary: [outcomeSources],
      },
    ),
    refunded_revenue: metric(
      'refunded_revenue',
      'money',
      [paidSources],
      'VERIFIED',
      () => refunded,
      { revenueType: 'REFUNDED_REVENUE' },
    ),
    net_verified_revenue: metric(
      'net_verified_revenue',
      'money',
      [paidSources],
      'DERIVED',
      () => verifiedPaid - refunded,
      {
        revenueType: 'NET_VERIFIED_REVENUE',
      },
    ),
    expected_revenue: metric(
      'expected_revenue',
      'money',
      [expectedSources],
      'VERIFIED',
      () => sum(outcomes.filter((o) => OPEN.has(o.state)).map((o) => o.expectedValueBase)),
      { revenueType: 'EXPECTED_REVENUE' },
    ),
    committed_revenue: metric(
      'committed_revenue',
      'money',
      [expectedSources, outcomeSources],
      'DERIVED',
      () =>
        sum(
          outcomes
            .filter(
              (o) =>
                (o.state === 'committed' || o.state === 'completed') && o.payments.length === 0,
            )
            .map((o) => o.expectedValueBase),
        ),
      { revenueType: 'COMMITTED_REVENUE', outcomeBased: true },
    ),
    attributed_verified_revenue: metric(
      'attributed_verified_revenue',
      'money',
      [paidSources, tracking],
      'ATTRIBUTED',
      () => attributedPaid,
      {
        revenueType: 'ATTRIBUTED_VERIFIED_REVENUE',
        ...(verifiedTotal > 0 ? { coverage: attributedPaid / verifiedTotal } : {}),
      },
    ),
    customers: metric(
      'customers',
      'count',
      [customerSources],
      'VERIFIED',
      () =>
        // Point-in-time snapshot at the end of the period, so the comparison shows growth.
        input.records.filter(
          (r) => r.canonicalType === 'customer' && !r.deleted && r.occurredAt <= period.to,
        ).length,
    ),
    repeat_customer_rate: metric(
      'repeat_customer_rate',
      'ratio',
      [customerSources, outcomeSources],
      'DERIVED',
      repeatRate,
      { outcomeBased: true },
    ),
    avg_verified_revenue_per_completed: metric(
      'avg_verified_revenue_per_completed',
      'money',
      [paidSources, outcomeSources],
      'DERIVED',
      () => (completed.length ? Math.round(verifiedPaid / completed.length) : null),
      { outcomeBased: true },
    ),
    lead_to_committed_rate: metric(
      'lead_to_committed_rate',
      'ratio',
      [intentSources, outcomeSources],
      'DERIVED',
      () => ratio(committed, intents),
      {
        outcomeBased: true,
      },
    ),
    committed_to_completed_rate: metric(
      'committed_to_completed_rate',
      'ratio',
      [outcomeSources],
      'DERIVED',
      () => ratio(completed.length, committed),
      {
        outcomeBased: true,
      },
    ),
    lead_to_completed_rate: metric(
      'lead_to_completed_rate',
      'ratio',
      [intentSources, outcomeSources],
      'DERIVED',
      () => ratio(completed.length, intents),
      {
        outcomeBased: true,
      },
    ),
    cancellation_rate: metric(
      'cancellation_rate',
      'ratio',
      [outcomeSources],
      'DERIVED',
      () => ratio(cancelled, outcomes.length),
      { outcomeBased: true },
    ),
    outcome_attribution_coverage: metric(
      'outcome_attribution_coverage',
      'ratio',
      [outcomeSources, tracking],
      'DERIVED',
      () => ratio(completedAttributed, completed.length),
    ),
    revenue_attribution_coverage: metric(
      'revenue_attribution_coverage',
      'ratio',
      [paidSources, tracking],
      'DERIVED',
      () => ratio(attributedPaid, verifiedTotal),
    ),
    ad_spend: metric('ad_spend', 'money', [adSources], 'OBSERVED', () => adSpend, {
      ...(adSpendUnavailableReason ? { unavailableReason: adSpendUnavailableReason } : {}),
    }),
    impressions: metric('impressions', 'count', [adSources], 'OBSERVED', () => adImpressions),
    clicks: metric('clicks', 'count', [adSources], 'OBSERVED', () => adClicks),
    ctr: metric('ctr', 'ratio', [adSources], 'DERIVED', () => ratio(adClicks, adImpressions)),
    cpc: metric(
      'cpc',
      'money',
      [adSources],
      'DERIVED',
      () => (adSpend === null ? null : ratio(adSpend, adClicks)),
      { ...(adSpendUnavailableReason ? { unavailableReason: adSpendUnavailableReason } : {}) },
    ),
    cpm: metric(
      'cpm',
      'money',
      [adSources],
      'DERIVED',
      () => (adSpend === null ? null : ratio(adSpend * 1_000, adImpressions)),
      { ...(adSpendUnavailableReason ? { unavailableReason: adSpendUnavailableReason } : {}) },
    ),
    conversions: metric('conversions', 'count', [adSources], 'OBSERVED', () => adConversions),
    cpa: metric(
      'cpa',
      'money',
      [adSources],
      'DERIVED',
      () => (adSpend === null ? null : ratio(adSpend, adConversions)),
      { ...(adSpendUnavailableReason ? { unavailableReason: adSpendUnavailableReason } : {}) },
    ),
    conversion_value: metric(
      'conversion_value',
      'money',
      [adSources],
      'OBSERVED',
      () => adConversionValue,
      {
        ...(conversionValueUnavailableReason
          ? { unavailableReason: conversionValueUnavailableReason }
          : {}),
      },
    ),
    roas: metric(
      'roas',
      'ratio',
      [adSources, paidSources, tracking],
      'ATTRIBUTED',
      () => (adSpend === null ? null : ratio(attributedPaid, adSpend)),
      {
        ...(verifiedTotal > 0 ? { coverage: attributedPaid / verifiedTotal } : {}),
        ...(adSpendUnavailableReason ? { unavailableReason: adSpendUnavailableReason } : {}),
      },
    ),
  }

  const funnel = buildFunnel(metrics, outcomes, connections)
  const sourceBreakdown = buildSources(
    input,
    outcomes,
    leads,
    sessions,
    payments,
    tracking.connections.length > 0,
    period,
  )
  const revenue = buildRevenue(input, payments, refunds, resolution)
  return {
    period,
    metrics,
    funnel,
    sources: sourceBreakdown.summary,
    sourceDaily: sourceBreakdown.daily,
    revenue,
    resolution,
    unmappedOutcomeShare,
    unmatchedPaymentCount: payments.filter((p) => p.clusterId === null).length,
  }
}

/** Adaptive funnel: stages come from capabilities, never from a fixed template (blueprint §35). */
function buildFunnel(
  metrics: Record<MetricKey, MetricResult>,
  outcomes: ResolvedOutcome[],
  connections: Connection[],
): FunnelStage[] {
  const stages: FunnelStage[] = []
  const push = (key: FunnelStage['key'], m: Pick<MetricResult, 'value' | 'trust'>) => {
    const previous = stages.at(-1)
    stages.push({
      key,
      value: m.value,
      trust: m.trust,
      conversionFromPrevious: previous?.value && m.value !== null ? m.value / previous.value : null,
    })
  }
  if (connections.some((c) => c.capabilities.webSessions)) push('sessions', metrics.sessions)
  if (metrics.new_intents.availability !== 'unavailable') push('intents', metrics.new_intents)
  if (metrics.committed_outcomes.availability !== 'unavailable')
    push('committed', metrics.committed_outcomes)
  if (metrics.completed_outcomes.availability !== 'unavailable')
    push('completed', metrics.completed_outcomes)
  if (metrics.verified_paid_revenue.availability !== 'unavailable') {
    const paid = outcomes.filter((o) => o.state === 'completed' && o.payments.length > 0).length
    push('paid', { value: paid, trust: metrics.verified_paid_revenue.trust })
  }
  return stages
}

function buildSources(
  input: AnalysisInput,
  outcomes: ResolvedOutcome[],
  leads: CanonicalRecord[],
  sessions: CanonicalRecord[],
  payments: Resolution['payments'],
  hasTracking: boolean,
  period: Period,
): { summary: SourceRow[]; daily: DailySourceRow[] } {
  const rows = new Map<string, SourceRow>()
  const dailyRows = new Map<string, DailySourceRow>()
  const makeRow = (channel: string): SourceRow => ({
    channel,
    sessions: hasTracking ? 0 : null,
    intents: 0,
    committed: 0,
    completed: 0,
    verifiedRevenue: 0,
    attributed: channel !== UNATTRIBUTED_CHANNEL,
    leadToCompletedRate: null,
    revenuePerCompleted: null,
  })
  const row = (channel: string): SourceRow => {
    let r = rows.get(channel)
    if (!r) {
      r = makeRow(channel)
      rows.set(channel, r)
    }
    return r
  }
  const dailyRow = (channel: string, occurredAt: string): DailySourceRow => {
    const date = occurredAt.slice(0, 10)
    const key = `${date}\u0000${channel}`
    let r = dailyRows.get(key)
    if (!r) {
      r = { date, ...makeRow(channel) }
      dailyRows.set(key, r)
    }
    return r
  }
  const each = (channel: string, occurredAt: string, update: (target: SourceRow) => void) => {
    update(row(channel))
    update(dailyRow(channel, occurredAt))
  }
  for (const s of sessions) {
    each(channelOfSession(s).key, s.occurredAt, (target) => {
      target.sessions = (target.sessions ?? 0) + 1
    })
  }
  for (const lead of leads) {
    const channel = input.attribution.byLead.get(lead.id)?.channel.key ?? UNATTRIBUTED_CHANNEL
    each(channel, lead.occurredAt, (target) => {
      target.intents += 1
    })
  }
  for (const o of outcomes) {
    const channel = o.attribution?.channel.key ?? UNATTRIBUTED_CHANNEL
    each(channel, o.cluster.occurredAt, (target) => {
      if (o.cluster.leadIds.length === 0) target.intents += 1
      if (COMMITTED_OR_BEYOND.has(o.state)) target.committed += 1
      if (o.state === 'completed') target.completed += 1
    })
  }
  for (const p of payments) {
    const channel = isAttributed(p.attribution) ? p.attribution!.channel.key : UNATTRIBUTED_CHANNEL
    each(channel, p.record.occurredAt, (target) => {
      target.verifiedRevenue = (target.verifiedRevenue ?? 0) + (p.amountBase ?? 0)
    })
  }
  const finalize = (r: SourceRow) => {
    r.leadToCompletedRate = r.intents ? r.completed / r.intents : null
    r.revenuePerCompleted =
      r.completed && r.verifiedRevenue !== null ? Math.round(r.verifiedRevenue / r.completed) : null
    if (r.channel === UNATTRIBUTED_CHANNEL) r.sessions = null
  }
  for (const r of rows.values()) finalize(r)

  const periodEnd = new Date(Date.parse(period.to) - 1)
  const dailyChannels =
    rows.size > 0 ? [...rows.keys()] : [hasTracking ? DIRECT_CHANNEL : UNATTRIBUTED_CHANNEL]
  for (
    let cursor = new Date(`${period.from.slice(0, 10)}T00:00:00.000Z`);
    cursor <= periodEnd;
    cursor = new Date(cursor.getTime() + 86_400_000)
  ) {
    const date = cursor.toISOString().slice(0, 10)
    for (const channel of dailyChannels) dailyRow(channel, date)
  }
  for (const r of dailyRows.values()) finalize(r)

  // Total order so results never depend on storage order: named channels by revenue, then
  // direct, then unattributed last.
  const rank = (r: SourceRow) =>
    r.channel === UNATTRIBUTED_CHANNEL ? 2 : r.channel === DIRECT_CHANNEL ? 1 : 0
  const compare = (a: SourceRow, b: SourceRow) =>
    rank(a) - rank(b) ||
    (b.verifiedRevenue ?? 0) - (a.verifiedRevenue ?? 0) ||
    b.intents - a.intents ||
    a.channel.localeCompare(b.channel)
  return {
    summary: [...rows.values()].sort(compare),
    daily: [...dailyRows.values()].sort((a, b) => a.date.localeCompare(b.date) || compare(a, b)),
  }
}

function buildRevenue(
  input: AnalysisInput,
  payments: Resolution['payments'],
  refunds: Resolution['refunds'],
  resolution: Resolution,
): RevenueBreakdown {
  const daily = new Map<string, { verifiedPaid: number; refunded: number }>()
  const day = (iso: string) => {
    const key = iso.slice(0, 10)
    if (!daily.has(key)) daily.set(key, { verifiedPaid: 0, refunded: 0 })
    return daily.get(key)!
  }
  for (const p of payments) day(p.record.occurredAt).verifiedPaid += p.amountBase ?? 0
  for (const r of refunds) day(r.record.occurredAt).refunded += r.amountBase ?? 0

  const byConnection = new Map<string, number>()
  for (const p of payments)
    byConnection.set(
      p.record.connectionId,
      (byConnection.get(p.record.connectionId) ?? 0) + (p.amountBase ?? 0),
    )

  const clusterById = new Map(resolution.outcomes.map((o) => [o.cluster.id, o]))
  const byProduct = new Map<string, number>()
  const productLabel = (o: ResolvedOutcome | undefined) => {
    for (const member of o?.cluster.members ?? []) {
      const ref = member.relations.product
      if (!ref) continue
      const product = input.records.find(
        (r) =>
          r.connectionId === member.connectionId &&
          r.source.providerEntityType === ref.providerEntityType &&
          r.source.providerEntityId === ref.providerEntityId,
      )
      if (product?.attributes.displayLabel) return product.attributes.displayLabel
    }
    return null
  }
  for (const p of payments) {
    const label = productLabel(p.clusterId ? clusterById.get(p.clusterId) : undefined) ?? 'unmapped'
    byProduct.set(label, (byProduct.get(label) ?? 0) + (p.amountBase ?? 0))
  }

  return {
    daily: [...daily.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, ...v })),
    byConnection: [...byConnection.entries()]
      .map(([connectionId, verifiedPaid]) => ({ connectionId, verifiedPaid }))
      .sort((a, b) => a.connectionId.localeCompare(b.connectionId)),
    byProduct: [...byProduct.entries()]
      .map(([label, verifiedPaid]) => ({ label, verifiedPaid }))
      .sort((a, b) => b.verifiedPaid - a.verifiedPaid || a.label.localeCompare(b.label)),
  }
}
