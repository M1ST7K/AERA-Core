-- Language of the Telegram bot and Mini App per account. Accounts linked before this migration
-- used the Russian-only bot, so they keep Russian.
ALTER TABLE "telegram_accounts" ADD COLUMN "language" text DEFAULT 'ru' NOT NULL;
