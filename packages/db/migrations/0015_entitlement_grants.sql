CREATE TYPE "public"."entitlement_source_type" AS ENUM(
  'PLAN',
  'ADDON',
  'TRIAL',
  'PROMOTION',
  'MANUAL',
  'ENTERPRISE_AGREEMENT'
);
--> statement-breakpoint

CREATE TABLE "entitlement_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "key" text NOT NULL,
  "boolean_value" boolean,
  "number_value" integer,
  "source_type" "entitlement_source_type" NOT NULL,
  "source_id" text NOT NULL,
  "starts_at" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "entitlement_grants_exactly_one_value"
    CHECK (
      ("entitlement_grants"."boolean_value" is not null and "entitlement_grants"."number_value" is null)
      or
      ("entitlement_grants"."boolean_value" is null and "entitlement_grants"."number_value" is not null)
    ),
  CONSTRAINT "entitlement_grants_number_non_negative"
    CHECK ("entitlement_grants"."number_value" is null or "entitlement_grants"."number_value" >= 0),
  CONSTRAINT "entitlement_grants_interval_valid"
    CHECK ("entitlement_grants"."ends_at" is null or "entitlement_grants"."ends_at" > "entitlement_grants"."starts_at")
);
--> statement-breakpoint

ALTER TABLE "entitlement_grants"
ADD CONSTRAINT "entitlement_grants_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint

CREATE INDEX "entitlement_grants_effective_idx"
ON "entitlement_grants" USING btree ("workspace_id", "key", "starts_at", "ends_at");
--> statement-breakpoint

CREATE INDEX "entitlement_grants_source_idx"
ON "entitlement_grants" USING btree ("workspace_id", "source_type", "source_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "entitlement_grants_source_key_unique"
ON "entitlement_grants" USING btree ("workspace_id", "key", "source_type", "source_id");
