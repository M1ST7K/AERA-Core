export const AUDIT_ACTIONS = [
  'login',
  'logout',
  'connection_created',
  'connection_removed',
  'credential_changed',
  'mapping_changed',
  'authority_changed',
  'manual_sync',
  'file_imported',
  'role_changed',
  'workspace_changed',
  'reprocess_requested',
] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]

/** Immutable to regular users (blueprint §89). Never contains secrets or raw payloads. */
export type AuditEntry = {
  id: string
  workspaceId: string
  actorId: string
  action: AuditAction
  targetType: string
  targetId: string
  at: string
  details: Record<string, string | number | boolean | null>
}

export const SYNC_JOB_STATES = [
  'queued',
  'running',
  'partial',
  'succeeded',
  'failed',
  'dead_lettered',
  'rate_limited',
  'auth_required',
  'mapping_required',
  'cancelled',
] as const
export type SyncJobState = (typeof SYNC_JOB_STATES)[number]

export type SyncJobKind = 'initial' | 'incremental' | 'reconciliation' | 'webhook'

/** Blueprint §26. */
export type SyncJob = {
  id: string
  workspaceId: string
  connectionId: string
  kind: SyncJobKind
  state: SyncJobState
  cursor: string | null
  recordsFetched: number
  recordsNormalized: number
  duplicates: number
  warnings: string[]
  retryCount: number
  nextRetryAt: string | null
  leaseExpiresAt: string | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  errorCode: string | null
}
