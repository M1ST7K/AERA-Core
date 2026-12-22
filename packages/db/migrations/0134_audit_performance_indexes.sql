CREATE INDEX IF NOT EXISTS "call_analysis_jobs_delete_after_idx" ON "call_analysis_jobs" ("delete_after");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_analysis_jobs_state_completed_idx" ON "call_analysis_jobs" ("state", "completed_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_deals_workspace_owner_idx" ON "crm_deals" ("workspace_id", "owner_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_contacts_workspace_phone_idx" ON "crm_contacts" ("workspace_id", "phone");
