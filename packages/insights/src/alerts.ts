import {
  severityAtLeast,
  type AlertDelivery,
  type AlertInstance,
  type AlertKind,
  type AlertRule,
} from '@aera/domain'
import type { Insight, InsightType } from './index'

const INSIGHT_ALERT_KIND: Record<InsightType, AlertKind> = {
  LEAD_TO_OUTCOME_DROP: 'conversion',
  OUTCOME_COMPLETION_DROP: 'conversion',
  CANCELLATION_SPIKE: 'pipeline',
  REVENUE_DROP: 'revenue',
  REVENUE_ANOMALY: 'anomaly',
  AVERAGE_VALUE_DROP: 'revenue',
  SOURCE_QUALITY_GAP: 'pipeline',
  ATTRIBUTION_COVERAGE_LOW: 'pipeline',
  CONNECTION_STALE: 'staleness',
  SCHEMA_MAPPING_BROKEN: 'connector_failure',
  UNMATCHED_PAYMENT_SPIKE: 'pipeline',
  CROSS_SOURCE_CONFLICT_SPIKE: 'pipeline',
}

export function alertKindForInsight(type: InsightType): AlertKind {
  return INSIGHT_ALERT_KIND[type]
}

function deliveriesFor(rule: AlertRule, at: string): AlertDelivery[] {
  return rule.destinations
    .filter((destination) => destination.enabled)
    .map((destination) =>
      destination.channel === 'in_app'
        ? {
            destinationId: destination.id,
            channel: destination.channel,
            status: 'delivered' as const,
            attemptedAt: at,
            detail: null,
          }
        : {
            destinationId: destination.id,
            channel: destination.channel,
            status: 'pending' as const,
            attemptedAt: at,
            detail: 'CHANNEL_ADAPTER_REQUIRED',
          },
    )
}

/**
 * Converts already evidence-backed insights into rule-scoped alert instances.
 * No provider raw data or invented metric is introduced here.
 */
export function alertForInsight(
  workspaceId: string,
  rule: AlertRule,
  insight: Insight,
  at: string,
): AlertInstance | null {
  if (!rule.enabled || rule.workspaceId !== workspaceId) return null
  if (!severityAtLeast(insight.severity, rule.minimumSeverity)) return null
  const kind = alertKindForInsight(insight.type)
  if (!rule.kinds.includes(kind)) return null

  const affectedKey = insight.affected
    .map((item) => `${item.kind}:${item.id}`)
    .sort()
    .join(',')
  const episodeKey = insight.anomaly?.observedAt ?? 'active'
  const fingerprint = `${rule.id}:${insight.type}:${affectedKey}:${episodeKey}`
  return {
    id: `alert:${fingerprint}`,
    workspaceId,
    ruleId: rule.id,
    fingerprint,
    kind,
    sourceType: 'insight',
    sourceId: insight.id,
    severity: insight.severity,
    titleKey: insight.titleKey,
    params: insight.params,
    status: 'open',
    firstTriggeredAt: at,
    lastTriggeredAt: at,
    occurrences: 1,
    acknowledgedBy: null,
    acknowledgedAt: null,
    resolvedAt: null,
    deliveries: deliveriesFor(rule, at),
  }
}

export function alertsForInsights(
  workspaceId: string,
  rules: readonly AlertRule[],
  insights: readonly Insight[],
  at: string,
): AlertInstance[] {
  return rules.flatMap((rule) =>
    insights
      .map((insight) => alertForInsight(workspaceId, rule, insight, at))
      .filter((alert): alert is AlertInstance => alert !== null),
  )
}
