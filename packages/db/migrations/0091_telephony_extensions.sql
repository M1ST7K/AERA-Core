-- PBX extension (внутренний номер) of each AERA user, for click-to-call and incoming call pop-ups.
CREATE TABLE IF NOT EXISTS "telephony_extensions" (
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"user_id" text NOT NULL,
	"extension" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "telephony_extensions_pk" PRIMARY KEY ("workspace_id","user_id")
);
