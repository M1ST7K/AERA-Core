import { channelOfSession, isAttributed, UNATTRIBUTED_CHANNEL } from '@aera/attribution'
import { isInPeriod, type CanonicalRecord, type OutcomeState, type Period } from '@aera/domain'
import { adSpendIn, type Analysis, type AnalysisInput, type MetricKey } from './analyze'
import type { ResolvedOutcome, ResolvedPayment } from './resolve'

/**
 * One record behind a metric value: the explorer's answer to "which records make this number?".
 * Rows come from the same resolution the metric used, so an additive metric equals the
 * aggregation of its rows exactly; nothing here is recalculated differently from `analyze`.
 */
export type MetricFact = {
  /** Canonical record id (stable across syncs). */
  id: string
  kind: 'payment' | 'refund' | 'outcome' | 'lead' | 'web_session' | 'customer' | 'spend'
  /** Canonical type of the record shown (an outcome is shown through one member). */
  canonicalType: CanonicalRecord['canonicalType']
  provider: string
  occurredAt: string
  connectionId: string
  providerEntityType: string
  providerEntityId: string
  label: string | null
  state: OutcomeState | null
  /** Base-currency minor units; null when unknown or not convertible (never 0 for unknown). */
  amountMinor: number | null
  /** -1 when the row lowers the metric (a refund inside net revenue). */
  sign: 1 | -1
  /** Attribution channel key, `unattributed`, or null where channels do not apply. */
  channel: string | null
}

export type FactAggregation = 'sum' | 'count'

const COMMITTED_OR_BEYOND: ReadonlySet<OutcomeState> = new Set([
  'committed',
  'completed',
  'refunded',
])
const OPEN: ReadonlySet<OutcomeState> = new Set(['created', 'qualified', 'committed'])

type Context = {
  input: AnalysisInput
  analysis: Analysis
  period: Period
  outcomes: ResolvedOutcome[]
  leads: CanonicalRecord[]
}

const base = (r: CanonicalRecord) => ({
  id: r.id,
  canonicalType: r.canonicalType,
  provider: r.provenance.provider,
  occurredAt: r.occurredAt,
  connectionId: r.connectionId,
  providerEntityType: r.source.providerEntityType,
  providerEntityId: r.source.providerEntityId,
  label: r.attributes.displayLabel ?? null,
})

function paymentFact(p: ResolvedPayment, kind: 'payment' | 'refund', sign: 1 | -1): MetricFact {
  return {
    ...base(p.record),
    kind,
    state: null,
    amountMinor: p.amountBase,
    sign,
    channel: isAttributed(p.attribution) ? p.attribution!.channel.key : UNATTRIBUTED_CHANNEL,
  }
}

/** An outcome is shown through the member whose state won resolution, else its earliest member. */
function outcomeFact(o: ResolvedOutcome, amountMinor: number | null): MetricFact {
  const record =
    o.cluster.members.find((m) => m.connectionId === o.stateConnectionId) ?? o.cluster.members[0]!
  return {
    ...base(record),
    id: o.cluster.id,
    kind: 'outcome',
    state: o.state,
    amountMinor,
    sign: 1,
    channel: o.attribution?.channel.key ?? UNATTRIBUTED_CHANNEL,
  }
}

function leadFact(ctx: Context, r: CanonicalRecord): MetricFact {
  return {
    ...base(r),
    kind: 'lead',
    state: r.state ?? null,
    amountMinor: null,
    sign: 1,
    channel: ctx.input.attribution.byLead.get(r.id)?.channel.key ?? UNATTRIBUTED_CHANNEL,
  }
}

const payments = (ctx: Context) =>
  ctx.analysis.resolution.payments.filter((p) => isInPeriod(p.record.occurredAt, ctx.period))
const refunds = (ctx: Context) =>
  ctx.analysis.resolution.refunds.filter((p) => isInPeriod(p.record.occurredAt, ctx.period))
const outcomesIn = (ctx: Context, pick: (o: ResolvedOutcome) => boolean) =>
  ctx.outcomes.filter(pick).map((o) => outcomeFact(o, null))

const DRILLABLE: Partial<
  Record<MetricKey, { aggregation: FactAggregation; facts: (ctx: Context) => MetricFact[] }>
> = {
  sessions: {
    aggregation: 'count',
    facts: (ctx) =>
      ctx.input.records
        .filter(
          (r) =>
            r.canonicalType === 'web_session' && !r.deleted && isInPeriod(r.occurredAt, ctx.period),
        )
        .map((r) => ({
          ...base(r),
          kind: 'web_session' as const,
          state: null,
          amountMinor: null,
          sign: 1 as const,
          channel: channelOfSession(r).key,
        })),
  },
  leads: { aggregation: 'count', facts: (ctx) => ctx.leads.map((r) => leadFact(ctx, r)) },
  qualified_leads: {
    aggregation: 'count',
    facts: (ctx) =>
      ctx.leads
        .filter((l) => l.state && ['qualified', 'committed', 'completed'].includes(l.state))
        .map((r) => leadFact(ctx, r)),
  },
  new_intents: {
    aggregation: 'count',
    facts: (ctx) => [
      ...ctx.leads.map((r) => leadFact(ctx, r)),
      ...outcomesIn(ctx, (o) => o.cluster.leadIds.length === 0),
    ],
  },
  committed_outcomes: {
    aggregation: 'count',
    facts: (ctx) => outcomesIn(ctx, (o) => COMMITTED_OR_BEYOND.has(o.state)),
  },
  completed_outcomes: {
    aggregation: 'count',
    facts: (ctx) => outcomesIn(ctx, (o) => o.state === 'completed'),
  },
  cancelled_outcomes: {
    aggregation: 'count',
    facts: (ctx) => outcomesIn(ctx, (o) => o.state === 'cancelled'),
  },
  lost_outcomes: {
    aggregation: 'count',
    facts: (ctx) => outcomesIn(ctx, (o) => o.state === 'lost'),
  },
  verified_paid_revenue: {
    aggregation: 'sum',
    facts: (ctx) => payments(ctx).map((p) => paymentFact(p, 'payment', 1)),
  },
  refunded_revenue: {
    aggregation: 'sum',
    facts: (ctx) => refunds(ctx).map((p) => paymentFact(p, 'refund', 1)),
  },
  net_verified_revenue: {
    aggregation: 'sum',
    facts: (ctx) => [
      ...payments(ctx).map((p) => paymentFact(p, 'payment', 1)),
      ...refunds(ctx).map((p) => paymentFact(p, 'refund', -1)),
    ],
  },
  attributed_verified_revenue: {
    aggregation: 'sum',
    facts: (ctx) =>
      payments(ctx)
        .filter((p) => isAttributed(p.attribution))
        .map((p) => paymentFact(p, 'payment', 1)),
  },
  expected_revenue: {
    aggregation: 'sum',
    facts: (ctx) =>
      ctx.outcomes.filter((o) => OPEN.has(o.state)).map((o) => outcomeFact(o, o.expectedValueBase)),
  },
  committed_revenue: {
    aggregation: 'sum',
    facts: (ctx) =>
      ctx.outcomes
        .filter(
          (o) => (o.state === 'committed' || o.state === 'completed') && o.payments.length === 0,
        )
        .map((o) => outcomeFact(o, o.expectedValueBase)),
  },
  customers: {
    aggregation: 'count',
    facts: (ctx) =>
      ctx.input.records
        .filter(
          (r) => r.canonicalType === 'customer' && !r.deleted && r.occurredAt <= ctx.period.to,
        )
        .map((r) => ({
          ...base(r),
          kind: 'customer' as const,
          state: null,
          amountMinor: null,
          sign: 1 as const,
          channel: null,
        })),
  },
  ad_spend: {
    aggregation: 'sum',
    facts: (ctx) =>
      adSpendIn(ctx.input, ctx.period).records.map((r) => ({
        ...base(r),
        label: r.attributes.campaignName ?? r.attributes.displayLabel ?? null,
        kind: 'spend' as const,
        state: null,
        amountMinor: r.attributes.spend?.amountMinor ?? null,
        sign: 1 as const,
        channel: null,
      })),
  },
}

/**
 * Ratios, averages and estimates have no rows of their own: they are explained through the
 * additive metrics they are calculated from.
 */
export const METRIC_COMPONENTS: Partial<Record<MetricKey, MetricKey[]>> = {
  lead_to_committed_rate: ['committed_outcomes', 'new_intents'],
  committed_to_completed_rate: ['completed_outcomes', 'committed_outcomes'],
  lead_to_completed_rate: ['completed_outcomes', 'new_intents'],
  cancellation_rate: ['cancelled_outcomes'],
  outcome_attribution_coverage: ['completed_outcomes'],
  revenue_attribution_coverage: ['attributed_verified_revenue', 'verified_paid_revenue'],
  avg_verified_revenue_per_completed: ['verified_paid_revenue', 'completed_outcomes'],
  repeat_customer_rate: ['completed_outcomes', 'customers'],
  cost_per_lead: ['ad_spend', 'new_intents'],
  cac: ['ad_spend', 'verified_paid_revenue'],
  romi: ['verified_paid_revenue', 'ad_spend'],
  weighted_pipeline_revenue: ['expected_revenue'],
  projected_month_revenue: ['verified_paid_revenue', 'expected_revenue'],
}

export function factAggregation(key: MetricKey): FactAggregation | null {
  return DRILLABLE[key]?.aggregation ?? null
}

/** Records behind a metric for the analysis period, or null when the metric is not additive. */
export function metricFacts(
  input: AnalysisInput,
  analysis: Analysis,
  key: MetricKey,
): MetricFact[] | null {
  const entry = DRILLABLE[key]
  if (!entry) return null
  const period = analysis.period
  const ctx: Context = {
    input,
    analysis,
    period,
    outcomes: analysis.resolution.outcomes.filter((o) => isInPeriod(o.cluster.occurredAt, period)),
    leads: input.records.filter(
      (r) => r.canonicalType === 'lead' && !r.deleted && isInPeriod(r.occurredAt, period),
    ),
  }
  return entry.facts(ctx)
}

/** The value a set of rows adds up to; null amounts are unknown and never counted as 0. */
export function aggregateFacts(facts: readonly MetricFact[], aggregation: FactAggregation): number {
  if (aggregation === 'count') return facts.length
  return facts.reduce((sum, f) => sum + (f.amountMinor === null ? 0 : f.sign * f.amountMinor), 0)
}
