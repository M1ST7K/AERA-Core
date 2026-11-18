import {
  DIRECT_CHANNEL,
  UNATTRIBUTED_CHANNEL,
  channelOfSession,
  isAttributed,
  type AttributionIndex,
} from '@aera/attribution'
import {
  isConnectionDataStale,
  isEventOnlyConnection,
  lastDataAt,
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
import { acquisitionsIn, buildCacBreakdown, type CacBreakdown } from './cac'
import { projectedMonth, weightedPipeline } from './forecast'
import { averageVerifiedIncomingPayment, averageVerifiedPaidCompleted, paidCompletedStageValue } from './paid-funnel'
import { siteTrafficForPeriod } from './site-traffic'
import { projectReconciliation, type ReconciliationProjection } from './reconciliation'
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
  'avg_verified_incoming_payment',
  'lead_to_committed_rate',
  'committed_to_completed_rate',
  'lead_to_completed_rate',
  'cancellation_rate',
  'outcome_attribution_coverage',
  'revenue_attribution_coverage',
  'ad_spend',
  'cost_per_lead',
  'cac',
  'romi',
  'weighted_pipeline_revenue',
  'projected_month_revenue',
] as const
export type MetricKey = (typeof METRIC_KEYS)[number]

export function isMetricKey(value: string): value is MetricKey {
  return (METRIC_KEYS as readonly string[]).includes(value)
}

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

export type RevenueBreakdown = {
  /** Legacy UTC buckets, retained for older Desktop/Mobile and external clients. */
  daily: Array<{ date: string; verifiedPaid: number | null; refunded: number | null }>
  /** Company-calendar day buckets. Use only together with dailyTimeZone and period. */
  dailyLocal?: Array<{ date: string; verifiedPaid: number | null; refunded: number | null }>
  dailyTimeZone?: string
  byConnection: Array<{ connectionId: string; verifiedPaid: number | null }>
  byProduct: Array<{ label: string; verifiedPaid: number | null }>
}

/**
 * Spend and return of one ad campaign in the period (ADR-018). Revenue and ROMI are known only
 * when the campaign declares the UTM values of its links and exactly one campaign carries them;
 * otherwise they are null, never 0.
 */
export type CampaignRow = {
  connectionId: string
  campaignId: string
  name: string | null
  /** Base-currency minor units; spend in another currency is excluded and degrades `ad_spend`. */
  spend: number
  impressions: number | null
  clicks: number | null
  utmCampaign: string | null
  /** Verified paid revenue whose first deterministic touch carried this campaign's UTM. */
  attributedRevenue: number | null
  romi: number | null
}

export type Analysis = {
  period: Period
  metrics: Record<MetricKey, MetricResult>
  funnel: FunnelStage[]
  sources: SourceRow[]
  revenue: RevenueBreakdown
  campaigns: CampaignRow[]
  /** CAC per ad account, channel and campaign ({@link buildCacBreakdown}). */
  cac: CacBreakdown
  resolution: Resolution
  unmappedOutcomeShare: number
  unmatchedPaymentCount: number
  reconciliation: ReconciliationProjection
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
      .filter((c) => !isEventOnlyConnection(c))
      .map((c) => lastDataAt(c.health))
      .filter((t): t is string => !!t)
    if (times.length === 0) return null
    const oldest = times.reduce((min, t) => (t < min ? t : min))
    return Math.max(0, Math.round((now.getTime() - Date.parse(oldest)) / 1000))
  }

  const isStale = (c: Connection) => isConnectionDataStale(c, now, STALE_AFTER_SECONDS)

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
      spendBased?: boolean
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
        missingSource.capability === 'adSpend'
          ? 'SPEND_SOURCE_NOT_CONNECTED'
          : business.length === 0
            ? 'SOURCE_NOT_CONNECTED'
            : 'CAPABILITY_MISSING'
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
      (extra.spendBased === true && spend.mismatched) ||
      (unit === 'money' &&
        extra.revenueType !== 'EXPECTED_REVENUE' &&
        !extra.spendBased &&
        resolution.currencyMismatches.some((r) => inPeriod(r.occurredAt)))
    if (value === null) {
      return {
        ...base,
        value: null,
        trust: 'UNAVAILABLE',
        availability: 'unavailable',
        unavailableReason: 'INSUFFICIENT_DATA',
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

  const spendSources = contributors(
    (c) => c.capabilities.adSpend,
    'adSpend',
    'marketing_performance',
  )

  const sum = (values: Array<number | null>): number | null =>
    values.reduce<number | null>((total, value) => addKnownAmounts(total, value), 0)
  const ratio = (a: number | null, b: number | null) =>
    a === null || b === null || b === 0 ? null : a / b

  const payments = resolution.payments.filter((p) => inPeriod(p.record.occurredAt))
  const refunds = resolution.refunds.filter((p) => inPeriod(p.record.occurredAt))
  // Independent unmatched payment streams cannot prove that the same receipt
  // was not reported twice across two sources. Keep the average unknown in
  // that case; a valid source-specific/linked dedup must be established first.
  const paidConnectionIds = new Set(payments.map((payment) => payment.record.connectionId))
  const ambiguousCrossSourcePaymentCount = paidConnectionIds.size > 1 && payments.some((payment) => payment.clusterId === null)
  const verifiedPaid = sum(payments.map((p) => p.amountBase))
  const refunded = sum(refunds.map((p) => p.amountBase))
  const attributedPaid = sum(
    payments.filter((p) => isAttributed(p.attribution)).map((p) => p.amountBase),
  )
  const pipeline = weightedPipeline(outcomes, now)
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
  // Foreign-currency verified payments are intentionally omitted by resolution.
  // A completed deal with such a linked payment cannot contribute a trustworthy
  // paid-average numerator until an authorized conversion source is available.
  const unconvertedPaymentIds = new Set(
    resolution.currencyMismatches.filter((record) => inPeriod(record.occurredAt)).map((record) => record.id),
  )
  const completedWithUnconvertedPayment = completed.some((outcome) =>
    outcome.cluster.paymentIds.some((id) => unconvertedPaymentIds.has(id)),
  )


  const cancelled = byState('cancelled').length
  const lost = byState('lost').length
  const completedAttributed = completed.filter((o) => isAttributed(o.attribution)).length
  const sessions = input.records.filter(
    (r) => r.canonicalType === 'web_session' && !r.deleted && inPeriod(r.occurredAt),
  )
  // Provider reports contain aggregated daily *visits*, not individual sessions. When a
  // first-party tracking stream has actual sessions it remains authoritative; otherwise
  // select exactly one normalized site-analytics source. Never add GA4 and Metrica totals.
  const siteTraffic = siteTrafficForPeriod(connections, input.records, period)
  const useAggregateVisits = sessions.length === 0 && siteTraffic.connection !== null
  const sessionSource: Contributors = useAggregateVisits
    ? {
        connections: [siteTraffic.connection!],
        capability: 'marketingPerformance',
        sourceEntity: 'marketing_performance',
      }
    : tracking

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

  const spend = adSpendIn(input, period)
  const newPayingCustomers = acquisitionsIn(resolution, period).length
  const verifiedTotal = verifiedPaid
  const metrics: Record<MetricKey, MetricResult> = {
    sessions: metric('sessions', 'count', [sessionSource], 'OBSERVED', () =>
      useAggregateVisits ? siteTraffic.visits : sessions.length,
    ),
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
      () => (verifiedPaid === null || refunded === null ? null : verifiedPaid - refunded),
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
        ...(verifiedTotal !== null && attributedPaid !== null && verifiedTotal > 0
          ? { coverage: attributedPaid / verifiedTotal }
          : {}),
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
      () => averageVerifiedPaidCompleted(completed, inPeriod, completedWithUnconvertedPayment),
      { outcomeBased: true },
    ),
    avg_verified_incoming_payment: metric(
      'avg_verified_incoming_payment',
      'money',
      [paidSources],
      'DERIVED',
      () => averageVerifiedIncomingPayment(
        payments,
        ambiguousCrossSourcePaymentCount || resolution.currencyMismatches.some((record) =>
          record.attributes.direction === 'incoming' && inPeriod(record.occurredAt)),
      ),
    ),
    lead_to_committed_rate: metric(
      'lead_to_committed_rate',
      'ratio',
      [intentSources, outcomeSources],
      'DERIVED',
      // "leads + orphan deals" and "committed deals" are different units.
      // Neither a shared unique-intent cohort nor historical stage transitions are
      // demonstrated by the aggregate dashboard projection. Do not fake a conversion.
      () => null,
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
      // Completion counts cannot be divided by independent event counts and
      // labelled the percentage of original customers that completed a deal.
      () => null,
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
    ad_spend: metric('ad_spend', 'money', [spendSources], 'VERIFIED', () => spend.total, {
      spendBased: true,
    }),
    cost_per_lead: metric(
      'cost_per_lead',
      'money',
      [spendSources, intentSources],
      'DERIVED',
      () => (intents ? Math.round(spend.total / intents) : null),
      { spendBased: true, outcomeBased: true },
    ),
    cac: metric(
      'cac',
      'money',
      [spendSources, paidSources],
      'DERIVED',
      () => (newPayingCustomers ? Math.round(spend.total / newPayingCustomers) : null),
      { spendBased: true },
    ),
    // ROMI uses verified paid revenue only — never expected or committed revenue (ADR-008).
    romi: metric(
      'romi',
      'ratio',
      [spendSources, paidSources],
      'DERIVED',
      () =>
        spend.total > 0 && verifiedPaid !== null
          ? (verifiedPaid - spend.total) / spend.total
          : null,
      { spendBased: true },
    ),
    weighted_pipeline_revenue: metric(
      'weighted_pipeline_revenue',
      'money',
      [expectedSources],
      'ESTIMATED',
      () => pipeline.weightedMinor,
      { outcomeBased: true },
    ),
    projected_month_revenue: metric(
      'projected_month_revenue',
      'money',
      [
        ...(paidSources.connections.length ? [paidSources] : []),
        ...(expectedSources.connections.length ? [expectedSources] : []),
      ].length
        ? [
            ...(paidSources.connections.length ? [paidSources] : []),
            ...(expectedSources.connections.length ? [expectedSources] : []),
          ]
        : [paidSources],
      'ESTIMATED',
      () =>
        paidSources.connections.length > 0 && verifiedPaid === null
          ? null
          : projectedMonth({
              paidMinor: verifiedPaid,
              paidAvailable: paidSources.connections.length > 0,
              pipeline,
              hasOutcomeSource: expectedSources.connections.length > 0,
            }),
      { outcomeBased: true },
    ),
  }
  if (
    resolution.currencyMismatches.some((r) => inPeriod(r.occurredAt)) &&
    metrics.romi.availability === 'available'
  )
    metrics.romi = { ...metrics.romi, trust: 'DEGRADED', availability: 'degraded' }

  const funnel = buildFunnel(
    metrics,
    outcomes,
    connections,
    payments.filter((payment) => payment.clusterId === null).length,
    inPeriod,
    completedWithUnconvertedPayment,
  )
  const sources = buildSources(
    input,
    outcomes,
    leads,
    sessions,
    useAggregateVisits ? siteTraffic.records : [],
    payments,
    sessionSource.connections.length > 0,
  )
  const revenue = buildRevenue(input, payments, refunds, resolution)
  const campaigns = buildCampaigns(input, spend.records, payments)
  return {
    period,
    metrics,
    funnel,
    sources,
    revenue,
    campaigns,
    cac: buildCacBreakdown({
      period,
      connections,
      graph,
      resolution,
      spend,
      paidSourceConnected: paidSources.connections.length > 0,
      spendSourceConnected: spendSources.connections.length > 0,
    }),
    resolution,
    unmappedOutcomeShare,
    unmatchedPaymentCount: payments.filter((p) => p.clusterId === null).length,
    reconciliation: projectReconciliation(graph, resolution),
  }
}

/** A missing monetary input invalidates its bucket rather than silently becoming 0. */
function addKnownAmounts(left: number | null, right: number | null): number | null {
  if (
    left === null ||
    right === null ||
    !Number.isSafeInteger(left) ||
    !Number.isSafeInteger(right)
  )
    return null
  const result = left + right
  return Number.isSafeInteger(result) ? result : null
}

/**
 * Adaptive stage summary: stages are independent aggregates by event kind and period.
 * No common unique-record cohort / join provenance is carried by this API today.
 * Never turn a quotient of these counts into a user-facing "conversion rate".
 * When a verified joined cohort becomes available, expose that as a new explicit
 * provenance-backed contract rather than silently reviving this naive division.
 */
export function buildFunnel(
  metrics: Record<MetricKey, MetricResult>,
  outcomes: ResolvedOutcome[],
  connections: Connection[],
  unmatchedVerifiedPayments: number,
  inPeriod: (occurredAt: string) => boolean,
  hasUnconvertedLinkedPayments: boolean,
): FunnelStage[] {
  const stages: FunnelStage[] = []
  const push = (key: FunnelStage['key'], m: Pick<MetricResult, 'value' | 'trust'>) => {
    stages.push({
      key,
      value: m.value,
      trust: m.trust,
      // Aggregated traffic, enquiries, deals and payments need not represent
      // the same individuals, unique entities or lifecycle window.
      conversionFromPrevious: null,
    })
  }
  if (
    connections.some((c) => c.capabilities.webSessions) ||
    metrics.sessions.availability !== 'unavailable'
  )
    push('sessions', metrics.sessions)
  if (metrics.new_intents.availability !== 'unavailable') push('intents', metrics.new_intents)
  if (metrics.committed_outcomes.availability !== 'unavailable')
    push('committed', metrics.committed_outcomes)
  if (metrics.completed_outcomes.availability !== 'unavailable')
    push('completed', metrics.completed_outcomes)
  if (metrics.verified_paid_revenue.availability !== 'unavailable') {
    const linkedCompletedPaid = outcomes.filter(
      (o) => o.state === 'completed' &&
        o.payments.some((payment) => inPeriod(payment.record.occurredAt)),
    ).length
    const paid = hasUnconvertedLinkedPayments ? null : paidCompletedStageValue({
      linkedCompletedPaid,
      verifiedPaidRevenue: metrics.verified_paid_revenue.value,
      unmatchedVerifiedPayments,
    })
    push('paid', {
      value: paid,
      trust: paid === null ? 'UNAVAILABLE' : metrics.verified_paid_revenue.trust,
    })
  }
  return stages
}

function buildSources(
  input: AnalysisInput,
  outcomes: ResolvedOutcome[],
  leads: CanonicalRecord[],
  sessions: CanonicalRecord[],
  aggregateTraffic: CanonicalRecord[],
  payments: Resolution['payments'],
  hasTracking: boolean,
): SourceRow[] {
  const rows = new Map<string, SourceRow>()
  const row = (channel: string) => {
    let r = rows.get(channel)
    if (!r) {
      r = {
        channel,
        sessions: hasTracking ? 0 : null,
        intents: 0,
        committed: 0,
        completed: 0,
        verifiedRevenue: 0,
        attributed: channel !== UNATTRIBUTED_CHANNEL,
        leadToCompletedRate: null,
        revenuePerCompleted: null,
      }
      rows.set(channel, r)
    }
    return r
  }
  for (const s of sessions) {
    const r = row(channelOfSession(s).key)
    r.sessions = (r.sessions ?? 0) + 1
  }
  for (const s of aggregateTraffic) {
    // Traffic-source totals are descriptive only; never invent per-session identity,
    // joins to CRM outcomes, or conversion attribution from aggregated statistics.
    const channel = s.attributes.utm?.source?.trim().toLowerCase() || UNATTRIBUTED_CHANNEL
    const r = row(channel)
    r.sessions = (r.sessions ?? 0) + (s.attributes.sessions ?? 0)
  }
  for (const lead of leads)
    row(input.attribution.byLead.get(lead.id)?.channel.key ?? UNATTRIBUTED_CHANNEL).intents += 1
  for (const o of outcomes) {
    const channel = o.attribution?.channel.key ?? UNATTRIBUTED_CHANNEL
    const r = row(channel)
    if (o.cluster.leadIds.length === 0) r.intents += 1
    if (COMMITTED_OR_BEYOND.has(o.state)) r.committed += 1
    if (o.state === 'completed') r.completed += 1
  }
  for (const p of payments) {
    const channel = isAttributed(p.attribution) ? p.attribution!.channel.key : UNATTRIBUTED_CHANNEL
    const r = row(channel)
    r.verifiedRevenue = addKnownAmounts(r.verifiedRevenue, p.amountBase)
  }
  for (const r of rows.values()) {
    // Channel enquiries and channel completions are independent period totals;
    // assignment to one channel does not prove that the same unique lead progressed.
    r.leadToCompletedRate = null
    // This row includes all verified payments attributed to the channel, not just
    // payments linked to its completed deals. Division would fabricate an average.
    // A provenance-backed per-channel paid-deal cohort is required first.
    r.revenuePerCompleted = null
    if (r.channel === UNATTRIBUTED_CHANNEL) r.sessions = null
  }
  // Total order so results never depend on storage order: named channels by revenue, then
  // direct, then unattributed last.
  const rank = (r: SourceRow) =>
    r.channel === UNATTRIBUTED_CHANNEL ? 2 : r.channel === DIRECT_CHANNEL ? 1 : 0
  return [...rows.values()].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (b.verifiedRevenue ?? 0) - (a.verifiedRevenue ?? 0) ||
      b.intents - a.intents ||
      a.channel.localeCompare(b.channel),
  )
}

function buildRevenue(
  input: AnalysisInput,
  payments: Resolution['payments'],
  refunds: Resolution['refunds'],
  resolution: Resolution,
): RevenueBreakdown {
  const daily = new Map<string, { verifiedPaid: number | null; refunded: number | null }>()
  const dailyLocal = new Map<string, { verifiedPaid: number | null; refunded: number | null }>()
  // UTC rows remain wire-compatible; local rows solve the midnight boundary mismatch
  // without assigning an aggregate UTC day's payments to a different local day.
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: input.workspace.timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
  })
  const localKey = (iso: string) => {
    const parts = formatter.formatToParts(new Date(iso))
    const get = (type: 'year' | 'month' | 'day') => parts.find((part) => part.type === type)!.value
    return `${get('year')}-${get('month')}-${get('day')}`
  }
  const bucket = (map: typeof daily, key: string) => {
    if (!map.has(key)) map.set(key, { verifiedPaid: 0, refunded: 0 })
    return map.get(key)!
  }
  for (const p of payments) {
    const at = p.record.occurredAt
    const utc = bucket(daily, at.slice(0, 10))
    const local = bucket(dailyLocal, localKey(at))
    utc.verifiedPaid = addKnownAmounts(utc.verifiedPaid, p.amountBase)
    local.verifiedPaid = addKnownAmounts(local.verifiedPaid, p.amountBase)
  }
  for (const refund of refunds) {
    const at = refund.record.occurredAt
    const utc = bucket(daily, at.slice(0, 10))
    const local = bucket(dailyLocal, localKey(at))
    utc.refunded = addKnownAmounts(utc.refunded, refund.amountBase)
    local.refunded = addKnownAmounts(local.refunded, refund.amountBase)
  }

  const byConnection = new Map<string, number | null>()
  for (const p of payments) {
    const previous = byConnection.get(p.record.connectionId)
    byConnection.set(
      p.record.connectionId,
      addKnownAmounts(previous === undefined ? 0 : previous, p.amountBase),
    )
  }

  const clusterById = new Map(resolution.outcomes.map((o) => [o.cluster.id, o]))
  const byProduct = new Map<string, number | null>()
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
    const previous = byProduct.get(label)
    byProduct.set(label, addKnownAmounts(previous === undefined ? 0 : previous, p.amountBase))
  }

  return {
    daily: [...daily.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, ...v })),
    dailyLocal: [...dailyLocal.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, ...v })),
    dailyTimeZone: input.workspace.timezone,
    byConnection: [...byConnection.entries()]
      .map(([connectionId, verifiedPaid]) => ({ connectionId, verifiedPaid }))
      .sort((a, b) => a.connectionId.localeCompare(b.connectionId)),
    byProduct: [...byProduct.entries()]
      .map(([label, verifiedPaid]) => ({ label, verifiedPaid }))
      .sort((a, b) =>
        a.verifiedPaid === null
          ? b.verifiedPaid === null
            ? a.label.localeCompare(b.label)
            : 1
          : b.verifiedPaid === null
            ? -1
            : b.verifiedPaid - a.verifiedPaid || a.label.localeCompare(b.label),
      ),
  }
}

/** Ad spend in the period, in base-currency minor units; other currencies are never converted. */
export function adSpendIn(input: AnalysisInput, period: Period) {
  const base = input.workspace.baseCurrency
  const records: CanonicalRecord[] = []
  let total = 0
  let mismatched = false
  for (const r of input.records) {
    if (
      r.canonicalType !== 'marketing_performance' ||
      r.deleted ||
      !isInPeriod(r.occurredAt, period)
    )
      continue
    // Marketing events without spend (e.g. email opens) are not cost rows.
    const cost = r.attributes.spend
    if (!cost) continue
    if (cost.currency !== base) {
      mismatched = true
      continue
    }
    total += cost.amountMinor
    records.push(r)
  }
  return { total, records, mismatched }
}

const utmKey = (value: string | undefined) => value?.trim().toLowerCase() || null

function buildCampaigns(
  input: AnalysisInput,
  spendRecords: CanonicalRecord[],
  payments: Resolution['payments'],
): CampaignRow[] {
  const rows = new Map<string, CampaignRow & { utmSource: string | null }>()
  for (const r of spendRecords) {
    const campaignId = r.attributes.campaignId ?? r.source.providerEntityId
    const key = `${r.connectionId}::${campaignId}`
    let row = rows.get(key)
    if (!row) {
      row = {
        connectionId: r.connectionId,
        campaignId,
        name: r.attributes.campaignName ?? null,
        spend: 0,
        impressions: null,
        clicks: null,
        utmCampaign: utmKey(r.attributes.utm?.campaign),
        utmSource: utmKey(r.attributes.utm?.source),
        attributedRevenue: null,
        romi: null,
      }
      rows.set(key, row)
    }
    row.spend += r.attributes.spend?.amountMinor ?? 0
    if (r.attributes.impressions !== undefined)
      row.impressions = (row.impressions ?? 0) + r.attributes.impressions
    if (r.attributes.clicks !== undefined) row.clicks = (row.clicks ?? 0) + r.attributes.clicks
    if (r.attributes.campaignName) row.name = r.attributes.campaignName
  }
  // A UTM campaign value claimed by two campaigns is ambiguous: neither gets revenue (ADR-009).
  const claims = new Map<string, number>()
  for (const row of rows.values())
    if (row.utmCampaign) claims.set(row.utmCampaign, (claims.get(row.utmCampaign) ?? 0) + 1)
  for (const row of rows.values()) {
    if (!row.utmCampaign || claims.get(row.utmCampaign) !== 1) continue
    let revenue: number | null = 0
    for (const p of payments) {
      if (!isAttributed(p.attribution) || !p.attribution?.sessionId) continue
      const session = input.graph.records.get(p.attribution.sessionId)
      const utm = session?.attributes.utm ?? {}
      if (utmKey(utm.campaign) !== row.utmCampaign) continue
      if (row.utmSource && utmKey(utm.source) !== row.utmSource) continue
      revenue = addKnownAmounts(revenue, p.amountBase)
    }
    row.attributedRevenue = revenue
    row.romi = row.spend > 0 && revenue !== null ? (revenue - row.spend) / row.spend : null
  }
  return [...rows.values()]
    .map(({ utmSource: _utmSource, ...row }) => row)
    .sort(
      (a, b) =>
        b.spend - a.spend ||
        a.connectionId.localeCompare(b.connectionId) ||
        a.campaignId.localeCompare(b.campaignId),
    )
}
