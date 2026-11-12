-- «Неразобранное»: callers and senders a person chose to ignore, so they stop showing as new clients.
CREATE TABLE IF NOT EXISTS "unsorted_dismissals" (
  "workspace_id" text NOT NULL,
  "key" text NOT NULL,
  "dismissed_by" text NOT NULL,
  "dismissed_at" timestamp with time zone NOT NULL,
  CONSTRAINT "unsorted_dismissals_workspace_id_key_pk" PRIMARY KEY ("workspace_id", "key")
);
--> statement-breakpoint
ALTER TABLE "unsorted_dismissals" ADD CONSTRAINT "unsorted_dismissals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_messages_unsorted_idx" ON "mail_messages" USING btree ("workspace_id", "sent_at") WHERE "contact_id" IS NULL AND "direction" = 'in';
--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN IF NOT EXISTS "collect_unsorted" boolean DEFAULT false NOT NULL;
