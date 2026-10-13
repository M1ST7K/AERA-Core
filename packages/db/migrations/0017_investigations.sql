CREATE TYPE "investigation_status" AS ENUM ('open', 'resolved', 'archived');

CREATE TABLE "investigations" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "title" text NOT NULL,
  "summary" text,
  "status" "investigation_status" DEFAULT 'open' NOT NULL,
  "owner_user_id" text NOT NULL,
  "created_by" text NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "resolved_at" timestamp with time zone,
  "archived_at" timestamp with time zone,
  CONSTRAINT "investigations_workspace_id_fk"
    FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  CONSTRAINT "investigations_workspace_id_id_uq" UNIQUE("workspace_id", "id"),
  CONSTRAINT "investigations_title_nonempty" CHECK (length(btrim("title")) > 0),
  CONSTRAINT "investigations_version_positive" CHECK ("version" > 0),
  CONSTRAINT "investigations_terminal_timestamps_check" CHECK (
    ("status" = 'open' AND "resolved_at" IS NULL AND "archived_at" IS NULL)
    OR ("status" = 'resolved' AND "resolved_at" IS NOT NULL AND "archived_at" IS NULL)
    OR ("status" = 'archived' AND "archived_at" IS NOT NULL)
  )
);

CREATE INDEX "investigations_workspace_status_updated_idx"
  ON "investigations" USING btree ("workspace_id", "status", "updated_at");
CREATE INDEX "investigations_workspace_owner_idx"
  ON "investigations" USING btree ("workspace_id", "owner_user_id", "updated_at");

CREATE TABLE "investigation_participants" (
  "workspace_id" text NOT NULL,
  "investigation_id" text NOT NULL,
  "user_id" text NOT NULL,
  "added_by" text NOT NULL,
  "added_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "investigation_participants_pk"
    PRIMARY KEY ("workspace_id", "investigation_id", "user_id"),
  CONSTRAINT "investigation_participants_investigation_fk"
    FOREIGN KEY ("workspace_id", "investigation_id")
    REFERENCES "public"."investigations"("workspace_id", "id") ON DELETE cascade
);

CREATE INDEX "investigation_participants_workspace_user_idx"
  ON "investigation_participants" USING btree ("workspace_id", "user_id");

CREATE TABLE "investigation_timeline" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "investigation_id" text NOT NULL,
  "sequence" integer NOT NULL,
  "kind" text NOT NULL,
  "actor_user_id" text,
  "at" timestamp with time zone DEFAULT now() NOT NULL,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  CONSTRAINT "investigation_timeline_investigation_fk"
    FOREIGN KEY ("workspace_id", "investigation_id")
    REFERENCES "public"."investigations"("workspace_id", "id") ON DELETE cascade,
  CONSTRAINT "investigation_timeline_workspace_investigation_sequence_uq"
    UNIQUE("workspace_id", "investigation_id", "sequence"),
  CONSTRAINT "investigation_timeline_workspace_investigation_id_uq"
    UNIQUE("workspace_id", "investigation_id", "id"),
  CONSTRAINT "investigation_timeline_sequence_positive" CHECK ("sequence" > 0),
  CONSTRAINT "investigation_timeline_kind_check" CHECK (
    "kind" IN (
      'created',
      'metadata_changed',
      'owner_changed',
      'participant_added',
      'participant_removed',
      'status_changed',
      'note_added',
      'signal_attached',
      'conclusion_recorded'
    )
  )
);

CREATE INDEX "investigation_timeline_workspace_investigation_idx"
  ON "investigation_timeline" USING btree ("workspace_id", "investigation_id", "sequence");

CREATE TABLE "investigation_signal_attachments" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "investigation_id" text NOT NULL,
  "timeline_event_id" text NOT NULL,
  "signal_id" text NOT NULL,
  "signal_snapshot" jsonb NOT NULL,
  "attached_by" text NOT NULL,
  "attached_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "investigation_signal_attachments_investigation_fk"
    FOREIGN KEY ("workspace_id", "investigation_id")
    REFERENCES "public"."investigations"("workspace_id", "id") ON DELETE cascade,
  CONSTRAINT "investigation_signal_attachments_timeline_fk"
    FOREIGN KEY ("workspace_id", "investigation_id", "timeline_event_id")
    REFERENCES "public"."investigation_timeline"("workspace_id", "investigation_id", "id") ON DELETE cascade,
  CONSTRAINT "investigation_signal_attachments_workspace_investigation_id_uq"
    UNIQUE("workspace_id", "investigation_id", "id")
);

CREATE INDEX "investigation_signal_attachments_signal_idx"
  ON "investigation_signal_attachments" USING btree ("workspace_id", "signal_id", "attached_at");

CREATE TABLE "investigation_evidence_snapshots" (
  "workspace_id" text NOT NULL,
  "investigation_id" text NOT NULL,
  "attachment_id" text NOT NULL,
  "evidence_id" text NOT NULL,
  "position" integer NOT NULL,
  "evidence_snapshot" jsonb NOT NULL,
  CONSTRAINT "investigation_evidence_snapshots_pk"
    PRIMARY KEY ("workspace_id", "investigation_id", "attachment_id", "evidence_id"),
  CONSTRAINT "investigation_evidence_snapshots_attachment_position_uq"
    UNIQUE("workspace_id", "investigation_id", "attachment_id", "position"),
  CONSTRAINT "investigation_evidence_snapshots_position_nonnegative" CHECK ("position" >= 0),
  CONSTRAINT "investigation_evidence_snapshots_attachment_fk"
    FOREIGN KEY ("workspace_id", "investigation_id", "attachment_id")
    REFERENCES "public"."investigation_signal_attachments"("workspace_id", "investigation_id", "id") ON DELETE cascade
);

CREATE TABLE "investigation_mutations" (
  "workspace_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "operation" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_hash" text NOT NULL,
  "result" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "investigation_mutations_pk"
    PRIMARY KEY ("workspace_id", "actor_id", "operation", "idempotency_key"),
  CONSTRAINT "investigation_mutations_workspace_fk"
    FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  CONSTRAINT "investigation_mutations_key_nonempty" CHECK (length(btrim("idempotency_key")) > 0),
  CONSTRAINT "investigation_mutations_request_hash_nonempty" CHECK (length(btrim("request_hash")) > 0)
);

CREATE INDEX "investigation_mutations_created_idx"
  ON "investigation_mutations" USING btree ("workspace_id", "created_at");
