-- Core #348: "not a duplicate" decisions are first-party data-quality state,
-- never external CRM writes. Only hashes of the pair and verified material state.
-- Preserve prior decisions after undo or invalidation for a minimal audit trail.
-- Rollback (only after accepted backup/retention review):
-- DROP TABLE IF EXISTS "data_quality_not_duplicate_decisions";
CREATE TABLE IF NOT EXISTS "data_quality_not_duplicate_decisions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "pair_hash" text NOT NULL,
  "material_hash" text NOT NULL,
  "actor_id" text NOT NULL,
  "reason" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "invalidated_at" timestamptz,
  "undone_at" timestamptz,
  "undone_by" text,
  CONSTRAINT "not_duplicate_pair_hash_format" CHECK ("pair_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "not_duplicate_material_hash_format" CHECK ("material_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "not_duplicate_reason" CHECK ("reason" IN ('different_entities', 'same_name_only', 'related_but_distinct', 'manual_review'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "not_duplicate_one_active_per_pair_idx"
  ON "data_quality_not_duplicate_decisions" ("workspace_id", "pair_hash")
  WHERE "undone_at" IS NULL AND "invalidated_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "not_duplicate_pair_history_idx"
  ON "data_quality_not_duplicate_decisions" ("workspace_id", "pair_hash", "created_at");
