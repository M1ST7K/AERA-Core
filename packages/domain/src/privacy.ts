export const RETENTION_DAY_OPTIONS = [30, 90, 180, 365, 730, 1095, 2555] as const
export type RetentionDays = (typeof RETENTION_DAY_OPTIONS)[number]

export const isRetentionDays = (value: unknown): value is RetentionDays =>
  typeof value === 'number' && (RETENTION_DAY_OPTIONS as readonly number[]).includes(value)

export type RetentionPolicy = {
  workspaceId: string
  rawEnvelopeDays: RetentionDays
  canonicalRecordDays: RetentionDays
  operationalSignalDays: RetentionDays
  updatedBy: string
  updatedAt: string
}

export const defaultRetentionPolicy = (
  workspaceId: string,
  actorId = 'system',
  at = new Date(0).toISOString(),
): RetentionPolicy => ({
  workspaceId,
  rawEnvelopeDays: 90,
  canonicalRecordDays: 365,
  operationalSignalDays: 90,
  updatedBy: actorId,
  updatedAt: at,
})

export type RetentionRunResult = {
  workspaceId: string
  rawEnvelopesDeleted: number
  canonicalRecordsDeleted: number
  operationalSignalsDeleted: number
  ranAt: string
}

export type PrivacyDeleteResult = {
  workspaceId: string
  connectionsDeleted: number
  rawEnvelopesDeleted: number
  canonicalRecordsDeleted: number
  investigationsDeleted: number
  alertsDeleted: number
  dataQualityIssuesDeleted: number
  completedAt: string
}

export type WorkspacePrivacyExport = {
  schemaVersion: 1
  generatedAt: string
  workspace: {
    id: string
    name: string
    baseCurrency: string
    timezone: string
    locale: string
  }
  connections: unknown[]
  records: unknown[]
  audit: unknown[]
}
