-- Deal source («Источник»: сайт, Авито, рекомендация) for AERA's own CRM. Free text, null = unknown.
-- Rollback: ALTER TABLE "crm_deals" DROP COLUMN IF EXISTS "source";
ALTER TABLE "crm_deals" ADD COLUMN IF NOT EXISTS "source" text;
