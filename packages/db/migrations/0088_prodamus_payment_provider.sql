-- Prodamus payment form for cards issued outside Russia (USD workspaces). The enum value is not
-- used by this migration, so PostgreSQL may commit it before application code creates rows.
ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'PRODAMUS';
