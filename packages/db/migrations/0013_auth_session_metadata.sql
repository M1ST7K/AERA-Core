CREATE TABLE "auth_session_metadata" (
  "session_id" text PRIMARY KEY NOT NULL,
  "device_id" text NOT NULL,
  "user_agent" text NOT NULL,
  CONSTRAINT "auth_session_metadata_session_id_auth_sessions_id_fk"
    FOREIGN KEY ("session_id") REFERENCES "public"."auth_sessions"("id")
    ON DELETE cascade ON UPDATE no action
);
