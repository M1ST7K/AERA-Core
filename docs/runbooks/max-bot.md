# MAX bot — production activation and release gate (05.11.2026)

Scope: **AERA-Core only**. Shared API at `/v1/max/webhook`. Website/Desktop/Mobile repositories are NOT changed. This runbook is a deployment plan, not proof that a bot is live.

## Implemented in the scoped branch

- Official MAX API: `https://platform-api2.max.ru`; token only in `Authorization` header, never URL.
- Russian Trusted Root CA from official `gu-st.ru` URL, fingerprint SHA-256 `D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31`, checked with OpenSSL on the authorized AERA VPS. Node trusts this extra root only in the API process; **TLS validation stays enabled**.
- Webhook verifies `X-Max-Bot-Api-Secret`, handles bot_started/bot_stopped/dialog_removed/message_created. Only 1:1 `dialog` messages from people are processed; workspace membership, workspace status, revoked linking and frozen product access are checked before data replies.
- Linked users: `/start`, `/help`, `/status`, `/sources`, `/summary` (7-day metrics), `/changes`, natural-language Ask AERA queries through existing metered semantic layer; delivery of scheduled notices/reports retains existing implementation. Unsupported or non-text inputs are ignored. No admin control commands or actions writing to a connected system.
- Duplicate `message_created` events are deduplicated by a **persistent PostgreSQL inbound receipt** (migration 0070), across API restarts/replicas. A 90-second lease enables recovery from abandoned work. Outbound delivery still has no provider-confirmed exactly-once guarantee.

## Secrets and identity

Production file: `/home/aera-deploy/.config/aera/runtime.env`, mode 0600, never Git/Obsidian. Provide **all four**:
`AERA_MAX_BOT_TOKEN` (from the owner), `AERA_MAX_BOT_USERNAME` (verified via authenticated GET /me), `AERA_MAX_WEBHOOK_SECRET` (new random 32+ character alphanumeric/url-safe), and `AERA_MAX_PUBLIC_BASE_URL=https://aera-api.5-23-54-14.sslip.io`. Limit token to API service, not worker, frontend, migration or logs. Treat any token pasted in chat as exposed; rotate it in the MAX portal before final publication if practical, and never reproduce it in a task or PR.

## Release gate (NOT satisfied until checked)

1. Confirm current GitHub/main and production exact SHA, clean trees and backup/rollback. The live check on 05.11 showed **both** at `0c943d538110add525dde51bbd63c2614a2e364c` with healthy API; earlier Obsidian divergence note was stale for this point in time.
2. PR review + executable targeted TypeScript, MAX config/client/webhook/Ask AERA tests and production Docker build. CI red/absent is not green. Maintain no unrelated backend feature changes.
3. On the AERA-only VPS, validate official TLS trust with `curl --cacert`, authenticate `GET /me` without printing token, confirm bot username. Confirm public HTTPS webhook accessibility and `401` for unsigned probes.
4. Deploy **only after approved scoped TZ is closed** via `bash infra/deploy/deploy.sh` in clean `/srv/aera`. Full guarded deployment checks API/worker/DB health and exact SHA; preserve rollback and do not use raw compose or auto-rollback migrations.
5. Verify MAX subscription `GET /subscriptions` includes `message_created`, bot_started and stopped, expected HTTPS URL, and secret is enabled without printing it.
6. Real MAX user acceptance: authorize linking from an actual AERA workspace, open opaque /start deep link before TTL; send /status, /sources, /summary, /changes, a free-text question; verify replies and source data, group isolation, unlink and stop. Confirm scheduled notification/report with a real linked destination and check delivery outcomes. Do not invent these results.
7. Post-deploy: prune only staging/build artifacts known to belong to this deployment, verify rollback image, clean Core main and Obsidian, record exact GitHub/runtime outcomes.

## Current blockers

Production MAX was **NOT CONFIGURED** on the last verified 0/4-key read; `/v1/max/webhook` replied 404 `MAX_NOT_CONFIGURED`. The first token verification failed on the VPS before authorization due to an untrusted MINCIFRY TLS chain; a verified public root certificate is now in the PR branch, but authenticated GET /me has since returned HTTP 200, is_bot=true, username id691606134262_bot, bot_id 539888680; the token value remains private and was not persisted. The separately approved remote operation returned no retrievable result, and a subsequent SSH inspection found **0/4 MAX keys** in `runtime.env`. CI runs on the MAX branch have been marked `failure` with no executable steps returned by the hosted runner: targeted testing is **not proved**. Deployment and real MAX acceptance remain open. Do not call source-level implementation a live release.

## Durable inbound webhook receipts (0070 migration)

- PR #336 includes `max_inbound_receipts` with unique (chat_id, message_id), an atomic 90-second claim lease and `done` state across Core API restarts/replicas. On an exception before confirmed completion, the handler releases the claim and MAX can retry. Existing legitimate linked accounts are unchanged.
- This is **not** an exactly-once guarantee for outbound messages: a process crash after a successful MAX send but before the `done` update can repeat a reply (and may consume an additional AI request). Provider idempotency/outbox acceptance remains a separate gate.
- Migration 0070 must be tested against production-compatible PostgreSQL before Core release; rollback `DROP TABLE max_inbound_receipts` is data-destructive and must not be automated.

- Retry semantics: MAX explicit 429 is retryable (HTTP 503 to trigger provider retry); ambiguous network/5xx reply outcomes are logged as unknown and not blindly re-sent. For provider HTTP 4xx, the conversation is marked processed without claiming delivery success. This does not eliminate the crash interval between reply and receipt completion.

## Inbound and outbound delivery policy

- On explicit MAX 429/rate-limit (`retryable`) the API releases the inbound claim and responds 503 for the MAX-delivered event to be retried.
- An unknown network/provider result **must not be blindly retried**, because MAX may already have delivered the response. This avoids the common duplicate-reply failure but may result in a missing reply; durable outbound acknowledgement/outbox is still an unresolved production improvement.
- No production credentials, SMS/telephone details, customer datasets or review tokens are committed to this repository.
