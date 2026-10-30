-- ТЗ 6: хранить нормализованный телефон второй стороны только в журнале звонков.
-- Сырой номер внешних CRM в canonical storage не добавляется: там используется SHA-256 ключ.
-- Rollback: ALTER TABLE "sales_calls" DROP COLUMN IF EXISTS "phone_key";
ALTER TABLE "sales_calls" ADD COLUMN IF NOT EXISTS "phone_key" text;
