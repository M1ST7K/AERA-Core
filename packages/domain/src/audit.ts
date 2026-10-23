export const AUDIT_ACTIONS = [
  'login',
  'logout',
  'connection_created',
  'connection_config_changed',
  'connection_removed',
  'credential_changed',
  'mapping_changed',
  'authority_changed',
  'manual_sync',
  'file_imported',
  'role_changed',
  'workspace_changed',
  'reprocess_requested',
  'first_revenue_brief_generated',
  'first_revenue_brief_viewed',
  'insight_feedback_recorded',
  'insight_lifecycle_changed',
  'value_event_recorded',
  'forecast_snapshot_recorded',
  'executive_brief_generated',
  'work_task_created',
  'work_task_updated',
  'work_task_completed',
  'work_task_deleted',
  'work_note_created',
  'work_note_updated',
  'work_note_deleted',
  'work_activity_recorded',
  'work_attachment_stored',
  'work_import_finished',
  'work_export_created',
  'work_duplicate_merged',
  'work_duplicate_rejected',
  'work_bulk_applied',
  'work_view_saved',
  'work_view_deleted',
  'work_record_updated',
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
  /** Attempts that ended in a transient failure or were abandoned by a crashed worker. */
  retryCount: number
  nextRetryAt: string | null
  /** A running job whose lease has expired is considered abandoned and may be reclaimed. */
  leaseExpiresAt: string | null
  /** Fencing token of the current claim; only its holder may renew or finish the job. */
  leaseOwner: string | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  errorCode: string | null
}
