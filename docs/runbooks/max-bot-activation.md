# MAX bot: activation and release gate (2026-11-05)

Scope: **AERA-Core only**. Website/Desktop/Mobile remain separate; all workspaces use the shared AERA API. No bot token is stored in GitHub, documentation or PR comments.

## Existing capabilities
- Verified, one-use, 15-minute link token from authenticated workspace to MAX personal dialog.
- Server-checked webhook secret; notifications and scheduled reports via MAX.
- This PR adds private-dialog commands `/start`, `/help`, `/status` and factual Ask AERA questions using the existing workspace and AI quota. Group/channel messages never yield workspace data.
- This is not a general-purpose LLM agent, and does not enable provider writes or lead-based bot automation.

## Secure activation
1. Verify the owner-supplied bot token with official `GET https://platform-api2.max.ru/me`, obtaining `username` from the API (not guessed).
2. Set in `/home/aera-deploy/.config/aera/runtime.env` (mode 600; **outside GitHub**): `AERA_MAX_BOT_TOKEN`, `AERA_MAX_BOT_USERNAME`, `AERA_MAX_WEBHOOK_SECRET` (new random 32+ bytes in URL-safe form), and `AERA_MAX_PUBLIC_BASE_URL=https://aera-api.5-23-54-14.sslip.io`.
3. Confirm HTTPS/443 delivery and official MAX subscription using `GET /subscriptions`. Subscription must include bot_started, bot_stopped, dialog_removed and message_created, with a secret.
4. Deploy **only after** Core-specific release gate: exact reviewed commit, runner/tests or equivalent executable validation, migration/rollback review, API+worker healthy, no unrelated Core migration rollout, safe cleanup.
5. In a real MAX account: use an authenticated AERA-generated link; test /start, /help, /status, a real supported metric question, stop/relink and outbound notification delivery. Do not fabricate test evidence.

## Known risks / stopping conditions
- Production configuration and live webhook acceptance are **not** established by a source-code PR.
- MAX webhooks are at-least-once; the new conversation handler currently has no **durable** inbound message-id ledger. A retry across a crash could repeat an answer/quota consumption; record this as a P0 gate before unrestricted launch.
- Validate the bot's moderation/public availability and genuine recipient test before claiming end-to-end success.
- If the supplied secret was pasted into a conversation, rotate it through the official MAX console once live migration is complete.
