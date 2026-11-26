export const AUDIT_ACTIONS = [
  'login',
  'logout',
  'connection_created',
  'connection_config_changed',
  'connection_removed',
  'connection_paused',
  'connection_resumed',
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
  'payment_decision_recorded',
  'payment_decision_undone',
  'payment_reminder_sent',
  'value_event_recorded',
  'forecast_snapshot_recorded',
  'executive_brief_generated',
  'analytics_view_created',
  'analytics_view_updated',
  'analytics_view_deleted',
  'saved_chart_created',
  'saved_chart_deleted',
  'metric_board_changed',
  'metric_report_changed',
  'metric_report_deleted',
  'analytics_annotation_created',
  'analytics_annotation_deleted',
  'analytics_exported',
  'native_record_created',
  'native_record_updated',
  'native_record_deleted',
  'native_record_restored',
  'native_record_merged',
  'automation_settings_changed',
  'workflow_saved',
  'workflow_toggled',
  'enrollment_recorded',
  'enrollment_ended',
  'run_recorded',
  'lead_recorded',
  'lead_decided',
  'routing_rule_saved',
  'form_saved',
  'form_submitted',
  'outbox_recorded',
  'webhook_attempted',
  'automation_origin_refused',
  'sales_mailbox_saved',
  'sales_template_saved',
  'sales_exclusion_saved',
  'sales_message_queued',
  'sales_message_sent',
  'sales_message_failed',
  'sales_conversation_assigned',
  'sales_conversation_closed',
  'sales_chat_recorded',
  'sales_call_logged',
  'sales_sequence_saved',
  'sales_sequence_enrolled',
  'sales_sequence_unenrolled',
  'sales_step_queued',
  'sales_meeting_scheduled',
  'sales_meeting_cancelled',
  'sales_playbook_saved',
  'sales_playbook_field_written',
  'sales_score_recorded',
  'sales_goal_saved',
  'sales_forecast_item_saved',
  'sales_forecast_committed',
  'sales_provider_event',
  'lifecycle_changed',
  'lifecycle_effect_queued',
  'platform_object_changed',
  'platform_permission_set_changed',
  'platform_extension_changed',
  'platform_dataset_exported',
  'platform_automation_executed',
  'platform_content_changed',
  'platform_sso_changed',
  'platform_assertion_verified',
  'customer_commerce_changed',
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
  'access_team_changed',
  'permission_set_changed',
  'access_assignment_changed',
  'report_subscription_created',
  'report_subscription_updated',
  'report_subscription_deleted',
  'api_key.created',
  'api_key.revoked',
  'api_key.mcp_call',
  'mcp.pii_settings_changed',
  'mcp_oauth.approved',
  'mcp_oauth.revoked',
  'mcp_oauth.mcp_call',
  'crm_agent.created',
  'crm_agent.failed',
  'crm_agent.deleted',
  'stale_deal_policy_changed',
  'mail_sla_policy_changed',
  'deal_cycle_policy_changed',
  'stale_deal_alert_delivered',
  'call_analysis_created',
  'call_analysis_deleted',
  'ask_aera_voice_stt_requested',
  'ask_aera_voice_stt_completed',
  // Core #348: reviewed CRM actions (preview, rejection, one confirmed provider write).
  'crm_action_previewed',
  'crm_action_rejected',
  'crm_action_executed',
  // Feature list 13.11: suppressions, plan import, call scripts, follow-ups, bot setup, portfolios.
  'signal_suppression_changed',
  'sales_plan_imported',
  'call_script_changed',
  'followup_created',
  'followup_settings_changed',
  'bot_setup_applied',
  'portfolio_changed',
  'stage_interval_metric_changed',
  // ADR-025 step 7: Ask pending actions (proposed, decided, executed through the route).
  'ask_aera_action_proposed',
  'ask_aera_action_confirmed',
  'ask_aera_action_rejected',
  'ask_aera_action_failed',
  'ask_model_view_updated',
] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]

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
  leaseOwner: string | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  errorCode: string | null
}
