export const ALERT_KINDS = [
  'threshold',
  'anomaly',
  'staleness',
  'connector_failure',
  'budget',
  'conversion',
  'revenue',
  'pipeline',
  'infrastructure_impact',
] as const
export type AlertKind = (typeof ALERT_KINDS)[number]

export const ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number]

export const NOTIFICATION_CHANNELS = [
  'in_app',
  'email',
  'telegram',
  'slack',
  'teams',
  'webhook',
] as const
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

export type NotificationDestination = {
  id: string
  channel: NotificationChannel
  label: string
  enabled: boolean
  /** Reference to secret/config outside the rule payload; never an inline credential. */
  configRef: string | null
}

export type AlertRule = {
  id: string
  workspaceId: string
  name: string
  enabled: boolean
  kinds: AlertKind[]
  minimumSeverity: AlertSeverity
  destinations: NotificationDestination[]
  createdAt: string
  updatedAt: string
}

export const ALERT_STATUSES = ['open', 'acknowledged', 'resolved'] as const
export type AlertStatus = (typeof ALERT_STATUSES)[number]

export type AlertDelivery = {
  destinationId: string
  channel: NotificationChannel
  status: 'delivered' | 'pending' | 'failed' | 'skipped'
  attemptedAt: string
  detail: string | null
}

export type AlertInstance = {
  id: string
  workspaceId: string
  ruleId: string
  fingerprint: string
  kind: AlertKind
  sourceType: 'insight'
  sourceId: string
  severity: AlertSeverity
  titleKey: string
  params: Record<string, string | number>
  status: AlertStatus
  firstTriggeredAt: string
  lastTriggeredAt: string
  occurrences: number
  acknowledgedBy: string | null
  acknowledgedAt: string | null
  resolvedAt: string | null
  deliveries: AlertDelivery[]
}

const severityRank: Record<AlertSeverity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
}

export const severityAtLeast = (severity: AlertSeverity, minimum: AlertSeverity): boolean =>
  severityRank[severity] >= severityRank[minimum]

export const defaultInAppAlertRule = (workspaceId: string, at: string): AlertRule => ({
  id: `default_in_app:${workspaceId}`,
  workspaceId,
  name: 'Important business signals',
  enabled: true,
  kinds: [...ALERT_KINDS],
  minimumSeverity: 'warning',
  destinations: [
    {
      id: 'default_in_app',
      channel: 'in_app',
      label: 'AERA',
      enabled: true,
      configRef: null,
    },
  ],
  createdAt: at,
  updatedAt: at,
})
