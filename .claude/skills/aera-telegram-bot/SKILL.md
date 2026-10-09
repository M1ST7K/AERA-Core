---
name: aera-telegram-bot
description: Conventions, UI rules and testing workflow for the AERA Telegram bot and Mini App (apps/api/src/telegram*.ts). Use whenever you change bot commands, callback buttons, digests, alerts, question answering, Mini App HTML, the webhook, or when asked to test, debug or check the live bot.
---

# AERA Telegram bot

Code: `apps/api/src/telegram.ts` (webhook, commands, Mini App API), `telegram-text.ts` (every
user-visible text), `telegram-notifications.ts` (digest and alert scheduler),
`telegram-miniapp.ts` (Mini App HTML), stores in `packages/db/src/telegram-*.ts`.

## Product rules

- Numbers come only from `@aera/semantic-layer`. The bot never estimates, rounds away a missing
  value or lets an AI model produce a figure. An unknown metric is `—` with the reason
  (`UNAVAILABLE` map in `telegram-text.ts`).
- **Money metrics are integer minor units.** Format with `formatValue`, which divides by 100.
  Never print `metric.value` for money directly.
- A change is an observation or a contribution, never a proven cause. Alerts end with that
  caveat.
- Never print i18n keys (`insight.*`), raw health statuses (`healthy`, `action_required`) or
  internal ids to users. Use `describeInsight` and `connectionStatusLabel`.
- Escape every provider- or user-controlled string with `escapeHtml` (messages use HTML parse
  mode).
- Expected (CRM) value is never called revenue without the "не оплата" qualifier.

## UI rules

- Order of a digest: **what changed** → key numbers with change → data state → hint that the
  user can ask a question.
- At most 3 items in "Главное", 5 in lists. Severity icons: 🔴 critical, 🟠 warning, 🔵 info.
- Ratios change in п.п. / pp, counts and money in %. Number format `ru-RU` for Russian,
  `en-US` for English (₽ stays for RUB).
- **Two languages.** Every user-visible text exists in Russian and English. Text functions take
  `lang` last (default `ru`); the account's `language` (`telegram_accounts.language`) decides,
  and before linking the message's `from.language_code` (`ru`/`uk`/`be`/`kk` → ru, else en, see
  `languageFromCode`). The Mini App picks its dictionary from `state.language`; `/language` and
  the Mini App settings switch it. Reply-keyboard buttons are recognised in both languages.
- Every proactive message carries one action button (open the relevant Mini App tab).
- Keep one message under ~1 500 characters; Telegram's hard limit is 4 096.
- For long structured reports consider Rich Messages (`tg-rich-messages`, `tg-rich-digest`
  skills) — check the client support notes there before switching formats.

## Testing

1. **Texts:** unit tests in `apps/api/src/telegram-text.test.ts` against the demo workspace
   (`bootstrapDemoApi`). Assert: no `insight.` keys, no raw statuses, escaping, money ÷ 100.
2. **Webhook:** call `app.request('/v1/telegram/webhook', …)` with header
   `x-telegram-bot-api-secret-token`. Without the header the route must return 401.
   Outgoing Bot API calls must go through an injectable transport in tests — never the real
   network.
3. **Scheduler:** drive `startTelegramNotificationScheduler` with a fixed `now` and a fake
   delivery store; assert one digest per local day and one alert per signal per day.
4. Run `pnpm format:check && pnpm check` before committing.

## Checking the live bot (read-only)

With the token in an env var (`TELEGRAM_BOT_TOKEN`), never pasted into files or commits:

```bash
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe"
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMyCommands"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$API/v1/telegram/webhook"   # expect 401
```

Read `pending_update_count`, `last_error_date`/`last_error_message` and compare the error time
with the API `uptimeSeconds` from `/v1/health`.

Do **not** call `setWebhook`, `deleteWebhook`, `setMyCommands`, `sendMessage` or any other
state-changing method against the production bot without the owner's explicit approval: the
API configures the bot itself on start (`configureTelegramBot`).
