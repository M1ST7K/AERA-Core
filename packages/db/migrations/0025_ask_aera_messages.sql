CREATE TABLE "ask_aera_messages" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL,
  "session_id" text NOT NULL,
  "role" text NOT NULL,
  "text" text NOT NULL,
  "kind" text,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "ask_aera_messages_role_check" CHECK ("role" in ('user', 'assistant'))
);
--> statement-breakpoint
ALTER TABLE "ask_aera_messages" ADD CONSTRAINT "ask_aera_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "ask_aera_messages_user_idx" ON "ask_aera_messages" USING btree ("workspace_id","user_id","created_at");
--> statement-breakpoint
CREATE INDEX "ask_aera_messages_session_idx" ON "ask_aera_messages" USING btree ("workspace_id","user_id","session_id","created_at");
