import { UNATTRIBUTED_CHANNEL } from '@aera/attribution'
import {
  ATTRIBUTION_COVERAGE_THRESHOLDS,
  sourceHealthModel,
  type Connection,
  type SourceHealthModel,
  type DataQualityIssue,
  type MetricResult,
  type Period,
  type TrustClass,
} from '@aera/domain'
import {
  STALE_AFTER_SECONDS,
  type Analysis,
  type MatureCacPlan,
  type MetricKey,
  type SourceReconciliation,
} from '@aera/metrics'

export const INSIGHT_TYPES = [
  'LEAD_TO_OUTCOME_DROP',
  'OUTCOME_COMPLETION_DROP',
  'CANCELLATION_SPIKE',
  'COMPLETED_OUTCOMES_DROP',
  'NEW_INTENTS_DROP',
  'REVENUE_DROP',
  'AVERAGE_VALUE_DROP',
  'SOURCE_QUALITY_GAP',
  'ATTRIBUTION_COVERAGE_LOW',
  'CONNECTION_STALE',
  'SCHEMA_MAPPING_BROKEN',
  'UNMATCHED_PAYMENT_SPIKE',
  'CROSS_SOURCE_CONFLICT_SPIKE',
  'DEAL_RISK_STALE',
  'FORECAST_GAP',
  'PIPELINE_DROP',
  'SOURCE_RECONCILIATION_GAP',
  'CAC_PLAN_EXCEEDED',
] as const
export type InsightType = (typeof INSIGHT_TYPES)[number]

/**
 * The machine code a client turns into words: the action reason when a person must act
 * (`credentials_invalid`, `access_denied`, …), otherwise `delayed` or `retrying`.
 */
export function connectionHealthCode(health: SourceHealthModel): string {
  return health.state === 'needs_action' ? (health.reason ?? 'source_error') : health.state
}

export type InsightSeverity = 'critical' | 'warning' | 'info'

export type InsightEvidence = {
  metricKey: string
  current: number | null
  comparison: number | null
  unit: MetricResult['unit'] | 'text'
  note?: string
  /** The one connection this evidence is about (connection-health evidence). */
  connectionId?: string
}

/** Evidence-backed insight card (blueprint §42). Wording is resolved from keys in the client. */
export type Insight = {
  id: string
  type: InsightType
  severity: InsightSeverity
  trust: TrustClass
  titleKey: string
  params: Record<string, string | number>
  magnitude: number | null
  evidence: InsightEvidence[]
  period: Period
  comparisonPeriod: Period
  affected: Array<{ kind: 'connection' | 'channel' | 'metric'; id: string }>
  nextView: 'funnel' | 'sources' | 'revenue' | 'data-quality' | 'integrations'
  /** Advisory only. Never a CRM write-back. */
  advisoryAction?: string
  calculationVersion: number
}

export type InsightContext = {
  current: Analysis
  comparison: Analysis
  connections: Connection[]
  issues: DataQualityIssue[]
  now: Date
  /** Latest mature business-period reconciliation; absent or null when there is none. */
  reconciliation?: SourceReconciliation | null
  /** Latest mature business-period CAC-plan evaluation; absent/null without a mature plan. */
  cacPlan?: MatureCacPlan | null
}

/** Blueprint §75. Rules operate on metrics only — never on provider raw data. */
export type InsightRule = {
  key: InsightType
  requiredMetrics: MetricKey[]
  minimumCoverage?: number
  evaluate(ctx: InsightContext): Insight | null
}

const RULES_VERSION = 1
const RELATIVE_DROP = 0.1

const change = (current: number | null, previous: number | null) =>
  current === null || previous === null || previous === 0 ? null : (current - previous) / previous

const weakestTrust = (...metrics: MetricResult[]): TrustClass =>
  metrics.some((m) => m.trust === 'DEGRADED')
    ? 'DEGRADED'
    : metrics.some((m) => m.trust === 'ATTRIBUTED')
      ? 'ATTRIBUTED'
      : 'DERIVED'

function comparisonRule(
  key: InsightType,
  metric: MetricKey,
  options: {
    direction: 'drop' | 'rise'
    threshold: number
    titleKey: string
    nextView: Insight['nextView']
    minCurrent?: number
    /** Ignore changes measured against a base this small (counts are noisy below it). */
    minComparison?: number
  },
): InsightRule {
  return {
    key,
    requiredMetrics: [metric],
    evaluate({ current, comparison }) {
      const a = current.metrics[metric]
      const b = comparison.metrics[metric]
      if (a.availability === 'unavailable' || b.availability === 'unavailable') return null
      const delta = change(a.value, b.value)
      if (delta === null) return null
      const triggered =
        options.direction === 'drop' ? delta <= -options.threshold : delta >= options.threshold
      if (!triggered || (options.minCurrent !== undefined && (a.value ?? 0) < options.minCurrent))
        return null
      if (options.minComparison !== undefined && (b.value ?? 0) < options.minComparison) return null
      return {
        id: `${key}:${current.period.from}`,
        type: key,
        severity: Math.abs(delta) >= options.threshold * 2 ? 'critical' : 'warning',
        trust: weakestTrust(a, b),
        titleKey: options.titleKey,
        params: { percent: Math.round(Math.abs(delta) * 100) },
        magnitude: delta,
        evidence: [{ metricKey: metric, current: a.value, comparison: b.value, unit: a.unit }],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: metric }],
        nextView: options.nextView,
        calculationVersion: RULES_VERSION,
      }
    },
  }
}

/**
 * Mature cross-source reconciliation whose gap reaches the workspace threshold. One insight per
 * business period (the id carries the period), so a persisting gap is reported once; immature,
 * stale, small and unknown comparisons never raise it.
 */
export const reconciliationGapRule: InsightRule = {
  key: 'SOURCE_RECONCILIATION_GAP',
  requiredMetrics: [],
  evaluate({ reconciliation, connections, now }) {
    if (!reconciliation) return null
    const gaps = reconciliation.comparisons
      .filter((c) => c.status === 'mismatch')
      .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0) || a.measure.localeCompare(b.measure))
    const worst = gaps[0]
    if (!worst) return null
    const rows = reconciliation.rows.filter(
      (r) => r.measure === worst.measure && (r.group === worst.from || r.group === worst.to),
    )
    const sources = rows.flatMap((r) => r.sources)
    const names = [...new Set(sources.map((s) => s.displayName))].sort((a, b) => a.localeCompare(b))
    const synced = sources
      .map((s) => s.latestSyncAt)
      .filter((t): t is string => t !== null)
      .sort()[0]
    const incomplete =
      rows.some((r) => r.availability === 'degraded') ||
      reconciliation.comparisons.some((c) => c.status === 'stale')
    const lastDay = new Date(Date.parse(reconciliation.period.to) - 1)
    const localDate = (at: Date) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: reconciliation.timezone }).format(at)
    return {
      id: `SOURCE_RECONCILIATION_GAP:${reconciliation.period.from}`,
      type: 'SOURCE_RECONCILIATION_GAP',
      severity: 'critical',
      trust: rows.some((r) => r.availability === 'degraded') ? 'DEGRADED' : 'DERIVED',
      titleKey: 'insight.sourceReconciliationGap',
      params: {
        measure: worst.measure,
        from: worst.from,
        to: worst.to,
        fromValue: worst.fromValue ?? 0,
        toValue: worst.toValue ?? 0,
        unit: worst.unit,
        currency: reconciliation.currency,
        percent: Math.round(worst.percent ?? 0),
        threshold: worst.thresholdPercent,
        periodFrom: localDate(new Date(reconciliation.period.from)),
        periodTo: localDate(lastDay),
        sources: names.join(', '),
        freshnessHours: synced
          ? Math.max(0, Math.round((now.getTime() - Date.parse(synced)) / 3_600_000))
          : -1,
        incomplete: incomplete ? 1 : 0,
        gaps: gaps.length,
      },
      magnitude: (worst.percent ?? 0) / 100,
      evidence: gaps.map((g) => ({
        metricKey: `reconciliation.${g.measure}`,
        current: g.toValue,
        comparison: g.fromValue,
        unit: g.unit,
        note: `${g.from}→${g.to}`,
      })),
      period: reconciliation.period,
      comparisonPeriod: reconciliation.period,
      affected: connections
        .filter((c) => sources.some((s) => s.connectionId === c.id))
        .map((c) => ({ kind: 'connection' as const, id: c.id })),
      nextView: 'data-quality',
      calculationVersion: RULES_VERSION,
    }
  },
}

/**
 * The owner set a CAC target for a deterministic channel key and the trustworthy CAC of the
 * latest mature business period is above that target by more than the configured threshold.
 * One period produces one stable signal even if the worst channel changes after a late correction.
 */
export const cacPlanExceededRule: InsightRule = {
  key: 'CAC_PLAN_EXCEEDED',
  requiredMetrics: ['cac'],
  evaluate({ cacPlan }) {
    if (!cacPlan?.trustworthy) return null
    const exceeded = cacPlan.comparisons
      .filter(
        (item) =>
          item.status === 'exceeded' && item.actualMinor !== null && item.excessPercent !== null,
      )
      .sort(
        (a, b) =>
          (b.excessPercent ?? 0) - (a.excessPercent ?? 0) ||
          a.channelKey.localeCompare(b.channelKey),
      )
    const worst = exceeded[0]
    if (!worst || worst.actualMinor === null || worst.excessPercent === null) return null
    const lastDay = new Date(Date.parse(cacPlan.period.to) - 1)
    const localDate = (at: Date) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: cacPlan.timezone }).format(at)
    return {
      id: `CAC_PLAN_EXCEEDED:${cacPlan.period.from}`,
      type: 'CAC_PLAN_EXCEEDED',
      severity: 'critical',
      trust: 'DERIVED',
      titleKey: 'insight.cacPlanExceeded',
      params: {
        channel: worst.channelKey,
        actualMinor: worst.actualMinor,
        targetMinor: worst.targetMinor,
        percent: worst.excessPercent,
        threshold: worst.thresholdPercent,
        currency: cacPlan.currency,
        periodFrom: localDate(new Date(cacPlan.period.from)),
        periodTo: localDate(lastDay),
        exceededCount: exceeded.length,
      },
      magnitude: worst.excessPercent / 100,
      evidence: exceeded.map((item) => ({
        metricKey: 'cac',
        current: item.actualMinor,
        comparison: item.targetMinor,
        unit: 'money' as const,
        note: item.channelKey,
      })),
      period: cacPlan.period,
      comparisonPeriod: cacPlan.period,
      affected: exceeded.map((item) => ({ kind: 'channel' as const, id: item.channelKey })),
      nextView: 'sources',
      calculationVersion: RULES_VERSION,
    }
  },
}

export const INSIGHT_RULES: InsightRule[] = [
  reconciliationGapRule,
  cacPlanExceededRule,
  comparisonRule('REVENUE_DROP', 'verified_paid_revenue', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.revenueDrop',
    nextView: 'revenue',
  }),
  comparisonRule('PIPELINE_DROP', 'weighted_pipeline_revenue', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.pipelineDrop',
    nextView: 'funnel',
  }),
  comparisonRule('LEAD_TO_OUTCOME_DROP', 'lead_to_committed_rate', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.leadToOutcomeDrop',
    nextView: 'funnel',
  }),
  comparisonRule('OUTCOME_COMPLETION_DROP', 'committed_to_completed_rate', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.completionDrop',
    nextView: 'funnel',
  }),
  comparisonRule('AVERAGE_VALUE_DROP', 'avg_verified_revenue_per_completed', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.averageValueDrop',
    nextView: 'revenue',
  }),
  comparisonRule('COMPLETED_OUTCOMES_DROP', 'completed_outcomes', {
    direction: 'drop',
    threshold: 0.2,
    titleKey: 'insight.completedOutcomesDrop',
    nextView: 'funnel',
    minComparison: 10,
  }),
  comparisonRule('NEW_INTENTS_DROP', 'new_intents', {
    direction: 'drop',
    threshold: 0.2,
    titleKey: 'insight.newIntentsDrop',
    nextView: 'funnel',
    minComparison: 20,
  }),
  comparisonRule('CANCELLATION_SPIKE', 'cancellation_rate', {
    direction: 'rise',
    threshold: 0.3,
    titleKey: 'insight.cancellationSpike',
    nextView: 'funnel',
  }),
  {
    key: 'SOURCE_QUALITY_GAP',
    requiredMetrics: ['lead_to_completed_rate', 'revenue_attribution_coverage'],
    minimumCoverage: ATTRIBUTION_COVERAGE_THRESHOLDS.warning,
    evaluate({ current, comparison }) {
      const coverage = current.metrics.revenue_attribution_coverage.value
      const overall = current.metrics.lead_to_completed_rate.value
      // Blueprint §31: no winner/loser channel claims under 50% attribution coverage.
      if (coverage === null || coverage < ATTRIBUTION_COVERAGE_THRESHOLDS.warning || !overall)
        return null
      const worst = current.sources
        .filter((r) => r.attributed && r.intents >= 10 && r.leadToCompletedRate !== null)
        .sort((a, b) => a.leadToCompletedRate! - b.leadToCompletedRate!)[0]
      if (!worst || worst.leadToCompletedRate! >= overall * 0.5) return null
      return {
        id: `SOURCE_QUALITY_GAP:${worst.channel}:${current.period.from}`,
        type: 'SOURCE_QUALITY_GAP',
        severity: 'warning',
        trust: coverage >= ATTRIBUTION_COVERAGE_THRESHOLDS.normal ? 'ATTRIBUTED' : 'DEGRADED',
        titleKey: 'insight.sourceQualityGap',
        params: {
          channel: worst.channel,
          rate: Math.round(worst.leadToCompletedRate! * 100),
          overall: Math.round(overall * 100),
        },
        magnitude: worst.leadToCompletedRate! / overall - 1,
        evidence: [
          {
            metricKey: 'lead_to_completed_rate',
            current: worst.leadToCompletedRate,
            comparison: overall,
            unit: 'ratio',
            note: 'channel_vs_workspace',
          },
          { metricKey: 'intents', current: worst.intents, comparison: null, unit: 'count' },
          {
            metricKey: 'revenue_attribution_coverage',
            current: coverage,
            comparison: null,
            unit: 'ratio',
          },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'channel', id: worst.channel }],
        nextView: 'sources',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'ATTRIBUTION_COVERAGE_LOW',
    requiredMetrics: ['revenue_attribution_coverage'],
    evaluate({ current, comparison }) {
      const m = current.metrics.revenue_attribution_coverage
      if (m.value === null || m.value >= ATTRIBUTION_COVERAGE_THRESHOLDS.normal) return null
      const unattributed = current.sources.find((r) => r.channel === UNATTRIBUTED_CHANNEL)
      return {
        id: `ATTRIBUTION_COVERAGE_LOW:${current.period.from}`,
        type: 'ATTRIBUTION_COVERAGE_LOW',
        severity: m.value < ATTRIBUTION_COVERAGE_THRESHOLDS.warning ? 'critical' : 'warning',
        trust: 'DERIVED',
        titleKey: 'insight.attributionCoverageLow',
        params: { percent: Math.round(m.value * 100) },
        magnitude: m.value,
        evidence: [
          {
            metricKey: 'revenue_attribution_coverage',
            current: m.value,
            comparison: comparison.metrics.revenue_attribution_coverage.value,
            unit: 'ratio',
          },
          {
            metricKey: 'unattributed_verified_revenue',
            current: unattributed?.verifiedRevenue ?? null,
            comparison: null,
            unit: 'money',
          },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'attributed_verified_revenue' }],
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'CONNECTION_STALE',
    requiredMetrics: [],
    evaluate({ connections, now, current, comparison }) {
      // One shared health model: a single retried transient error or a partial scan with fresh
      // data is not a connection problem; a delay is two missed scheduled syncs, at least an hour.
      const stale = connections
        .map((c) => ({ c, health: sourceHealthModel(c, now) }))
        .filter(({ health }) => health.state !== 'ok')
      if (stale.length === 0) return null
      return {
        id: `CONNECTION_STALE:${stale.map(({ c }) => c.id).join(',')}`,
        type: 'CONNECTION_STALE',
        severity: stale.some(({ health }) => health.state === 'needs_action') ? 'critical' : 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.connectionStale',
        params: {
          connections: stale.map(({ c }) => c.displayName).join(', '),
          count: stale.length,
        },
        magnitude: null,
        evidence: stale.map(({ c, health }) => ({
          metricKey: 'connection_health',
          current: null,
          comparison: null,
          unit: 'text' as const,
          note: `${c.displayName}: ${connectionHealthCode(health)}${health.lastSuccessAt ? ` @ ${health.lastSuccessAt}` : ''}`,
          connectionId: c.id,
        })),
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: stale.map(({ c }) => ({ kind: 'connection' as const, id: c.id })),
        nextView: 'integrations',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'SCHEMA_MAPPING_BROKEN',
    requiredMetrics: [],
    evaluate({ issues, current, comparison }) {
      const broken = issues.filter((i) => i.section === 'schema_drift' || i.section === 'mapping')
      if (broken.length === 0) return null
      return {
        id: `SCHEMA_MAPPING_BROKEN:${broken.length}`,
        type: 'SCHEMA_MAPPING_BROKEN',
        severity: broken.some((i) => i.severity === 'critical' || i.severity === 'high')
          ? 'critical'
          : 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.schemaMappingBroken',
        params: { count: broken.length },
        magnitude: null,
        evidence: broken.slice(0, 5).map((i) => ({
          metricKey: i.affectedMetrics[0] ?? 'mapping',
          current: null,
          comparison: null,
          unit: 'text' as const,
          note: `${i.messageKey}:${Object.values(i.messageParams).join('/')}`,
        })),
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [
          ...new Set(broken.map((i) => i.connectionId).filter((c): c is string => !!c)),
        ].map((id) => ({ kind: 'connection' as const, id })),
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'UNMATCHED_PAYMENT_SPIKE',
    requiredMetrics: ['verified_paid_revenue'],
    evaluate({ current, comparison }) {
      const a = current.unmatchedPaymentCount
      const b = comparison.unmatchedPaymentCount
      if (a < 5 || a < b * 2) return null
      return {
        id: `UNMATCHED_PAYMENT_SPIKE:${current.period.from}`,
        type: 'UNMATCHED_PAYMENT_SPIKE',
        severity: 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.unmatchedPaymentSpike',
        params: { count: a },
        magnitude: change(a, b),
        evidence: [{ metricKey: 'unmatched_payments', current: a, comparison: b, unit: 'count' }],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'attributed_verified_revenue' }],
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'CROSS_SOURCE_CONFLICT_SPIKE',
    requiredMetrics: [],
    evaluate({ current, comparison }) {
      const inPeriod = (a: Analysis) =>
        a.resolution.conflicts
          .filter((c) => c.concept === 'outcome_state')
          .filter((c) => {
            const o = a.resolution.outcomes.find((x) => x.cluster.id === c.canonicalEntityId)
            return o && o.cluster.occurredAt >= a.period.from && o.cluster.occurredAt < a.period.to
          }).length
      const x = inPeriod(current)
      const y = inPeriod(comparison)
      if (x < 5 || x < y * 2) return null
      return {
        id: `CROSS_SOURCE_CONFLICT_SPIKE:${current.period.from}`,
        type: 'CROSS_SOURCE_CONFLICT_SPIKE',
        severity: 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.conflictSpike',
        params: { count: x },
        magnitude: change(x, y),
        evidence: [
          { metricKey: 'cross_source_conflicts', current: x, comparison: y, unit: 'count' },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'cross_source_conflicts' }],
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'DEAL_RISK_STALE',
    requiredMetrics: ['weighted_pipeline_revenue'],
    evaluate({ current, comparison, now }) {
      const stale = current.resolution.outcomes.filter((outcome) => {
        if (outcome.payments.length > 0) return false
        if (
          outcome.state !== 'created' &&
          outcome.state !== 'qualified' &&
          outcome.state !== 'committed'
        )
          return false
        const age = now.getTime() - Date.parse(outcome.cluster.occurredAt)
        return Number.isFinite(age) && age > 14 * 86_400_000
      })
      if (stale.length === 0) return null
      return {
        id: `DEAL_RISK_STALE:${current.period.from}`,
        type: 'DEAL_RISK_STALE',
        severity: stale.length >= 5 ? 'critical' : 'warning',
        trust: 'ESTIMATED',
        titleKey: 'insight.dealRiskStale',
        params: { count: stale.length, action: 'review_open_deals' },
        magnitude: stale.length,
        evidence: [
          {
            metricKey: 'weighted_pipeline_revenue',
            current: current.metrics.weighted_pipeline_revenue.value,
            comparison: comparison.metrics.weighted_pipeline_revenue.value,
            unit: 'money',
            note: `${stale.length} open deals without payment older than 14 days`,
          },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'weighted_pipeline_revenue' }],
        nextView: 'revenue',
        advisoryAction: 'review_open_deals',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'FORECAST_GAP',
    requiredMetrics: ['projected_month_revenue'],
    evaluate({ current, comparison }) {
      const a = current.metrics.projected_month_revenue
      const b = comparison.metrics.projected_month_revenue
      if (a.availability === 'unavailable' || b.availability === 'unavailable') return null
      if (a.value === null || b.value === null || b.value === 0) return null
      const delta = (a.value - b.value) / b.value
      if (delta > -RELATIVE_DROP) return null
      return {
        id: `FORECAST_GAP:${current.period.from}`,
        type: 'FORECAST_GAP',
        severity: delta <= -RELATIVE_DROP * 2 ? 'critical' : 'warning',
        trust: weakestTrust(a, b),
        titleKey: 'insight.forecastGap',
        params: { percent: Math.round(Math.abs(delta) * 100), action: 'review_forecast' },
        magnitude: delta,
        evidence: [
          {
            metricKey: 'projected_month_revenue',
            current: a.value,
            comparison: b.value,
            unit: 'money',
          },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'projected_month_revenue' }],
        nextView: 'revenue',
        advisoryAction: 'review_forecast',
        calculationVersion: RULES_VERSION,
      }
    },
  },
]

const SEVERITY_RANK: Record<InsightSeverity, number> = { critical: 0, warning: 1, info: 2 }

const TRUST_RANK: Record<TrustClass, number> = {
  VERIFIED: 0,
  OBSERVED: 1,
  ATTRIBUTED: 2,
  DERIVED: 3,
  ESTIMATED: 4,
  DEGRADED: 5,
  UNAVAILABLE: 6,
}

/**
 * Ranking layer over the existing insight engine. It does not invent insights; it only orders
 * material + trusted + larger-magnitude observations first.
 */
export function rankInsights(insights: readonly Insight[]): Insight[] {
  return [...insights].sort((left, right) => {
    const severity = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity]
    if (severity !== 0) return severity
    const trust = TRUST_RANK[left.trust] - TRUST_RANK[right.trust]
    if (trust !== 0) return trust
    const magnitude = Math.abs(right.magnitude ?? 0) - Math.abs(left.magnitude ?? 0)
    if (magnitude !== 0) return magnitude
    return left.id.localeCompare(right.id)
  })
}

/**
 * Lifecycle identity. Period-scoped `insight.id` is never part of the fingerprint, so
 * ACKNOWLEDGED/RESOLVED state survives a rolling window.
 */
export function insightFingerprint(
  insight: Pick<Insight, 'type' | 'calculationVersion' | 'affected'>,
): string {
  const affected = [...new Set(insight.affected.map((item) => `${item.kind}:${item.id}`))]
    .sort()
    .join('|')
  return affected
    ? `${insight.type}:${insight.calculationVersion}:${affected}`
    : `${insight.type}:${insight.calculationVersion}`
}

/** Daily/weekly executive briefs only surface material, trusted, actionable insights. */
export function isMaterialTrustedActionable(insight: Insight): boolean {
  return (
    insight.severity !== 'info' &&
    insight.trust !== 'DEGRADED' &&
    insight.trust !== 'UNAVAILABLE' &&
    Boolean(insight.nextView)
  )
}

export function evaluateInsights(
  ctx: InsightContext,
  rules: readonly InsightRule[] = INSIGHT_RULES,
): Insight[] {
  return rankInsights(
    rules.map((rule) => rule.evaluate(ctx)).filter((i): i is Insight => i !== null),
  )
}
