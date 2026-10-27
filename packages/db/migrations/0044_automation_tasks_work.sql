-- Work tasks are the only task authority. Workflow create_task/complete_task write work_tasks.
-- automation_tasks stays in place, read-only, so this migration loses nothing and is reversible:
-- every copied row keeps its original id and carries a legacy_automation_task link.
-- Re-running the INSERTs is safe: they skip rows and links that already exist.
ALTER TABLE "automation_run_steps" ADD COLUMN IF NOT EXISTS "output_ref" text;
--> statement-breakpoint
INSERT INTO "work_tasks" (
  "id", "workspace_id", "title", "body", "type", "status", "due_at", "reminder_minutes",
  "owner_id", "origin", "version", "created_at", "updated_at", "created_by"
)
SELECT
  t."id",
  t."workspace_id",
  t."title",
  NULL,
  'todo',
  CASE WHEN t."status" = 'done' THEN 'completed' ELSE 'open' END,
  NULL,
  NULL,
  t."assignee_id",
  'workflow',
  1,
  to_char(t."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  to_char(t."updated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'system:automation-legacy'
FROM "automation_tasks" t
WHERE NOT EXISTS (SELECT 1 FROM "work_tasks" w WHERE w."id" = t."id");
--> statement-breakpoint
INSERT INTO "work_links" ("workspace_id", "from_type", "from_id", "to_type", "to_id")
SELECT t."workspace_id", 'task', t."id", 'legacy_automation_task', t."id"
FROM "automation_tasks" t
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "work_links" ("workspace_id", "from_type", "from_id", "to_type", "to_id")
SELECT t."workspace_id", 'task', t."id", 'lead', t."lead_id"
FROM "automation_tasks" t
WHERE t."lead_id" IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "work_links" ("workspace_id", "from_type", "from_id", "to_type", "to_id")
SELECT t."workspace_id", 'task', t."id", 'workflow_run', t."run_id"
FROM "automation_tasks" t
WHERE t."run_id" IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- The workflow link is added only when the run still exists in the same workspace; a task
-- whose run is gone keeps the legacy marker and no guessed workflow.
INSERT INTO "work_links" ("workspace_id", "from_type", "from_id", "to_type", "to_id")
SELECT t."workspace_id", 'task', t."id", 'workflow', r."workflow_id"
FROM "automation_tasks" t
JOIN "automation_runs" r ON r."id" = t."run_id" AND r."workspace_id" = t."workspace_id"
ON CONFLICT DO NOTHING;
