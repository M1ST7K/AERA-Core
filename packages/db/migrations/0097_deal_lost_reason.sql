-- Why a deal was lost, chosen when it is moved to a lost stage.
ALTER TABLE "crm_deals" ADD COLUMN IF NOT EXISTS "lost_reason" text;
