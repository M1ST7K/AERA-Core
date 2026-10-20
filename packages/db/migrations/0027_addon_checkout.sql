-- Add-ons bought in the middle of a paid period: an ADDON checkout carries only the extra CRMs or
-- AI packs and the end of the period they were prorated for.
ALTER TABLE "checkout_attempts" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'SUBSCRIPTION' NOT NULL;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD COLUMN IF NOT EXISTS "addon_period_end" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" DROP CONSTRAINT IF EXISTS "checkout_attempts_kind_check";
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_kind_check" CHECK (("checkout_attempts"."kind" = 'SUBSCRIPTION' and "checkout_attempts"."addon_period_end" is null) or ("checkout_attempts"."kind" = 'ADDON' and "checkout_attempts"."addon_period_end" is not null and "checkout_attempts"."integration_slot_quantity" + "checkout_attempts"."ai_request_pack_quantity" > 0));
