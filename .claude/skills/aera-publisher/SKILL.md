---
name: aera-publisher
description: Publish or schedule AERA posts and videos through the existing integrations (Buffer, Windsor, Typefully) with idempotent ledger bookkeeping — claim, publish, confirm with platform id, reconcile timeouts, record partial cross-posting. Use for every publication; never publish outside this flow.
---

# Publisher (spec §9)

States: research → draft → review → ready → scheduled → publishing → published / failed / skipped.
`cf` = `node .claude/content-factory/bin/cf.mjs`.

## Flow per slot

1. `cf gate <slot>` → fix every problem (image, rights, anti-cringe for humor, trend freshness).
2. `cf ready <slot> [--trend <id>]`.
3. `cf claim <slot>` — refuses duplicates, in-flight runs, exhausted retries; requires reconcile after a timeout.
4. Call the integration (table below). Re-read the slot and plan right before sending.
5. Success with a platform id/URL → `cf confirm <slot> --id <external_id> --url <url> --at <publishedAt>`.
   Scheduled in a queue → `cf scheduled <slot> --ref <buffer post id>`; confirm later from the sent post.
   Error → `cf fail <slot> --reason "<code: text>"` (max 3 attempts, then `cf skip --reason`).
   Timeout/unknown → **do not retry**: list recent posts on that platform; `cf reconcile <slot> --id ...` if found,
   else `cf reconcile <slot>` (→ failed).
6. Video episodes: three slots per episode; `cf crosspost <episode_id>` shows partial success.

## Integrations (verified 2026-11-27)

| Channel        | Publish                                                                                        | Notes                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| X              | Buffer channel `6b08908c8541f09ecbb5590c` (`create_post`); reserve Typefully social set 373447 | Buffer free org: **max 10 scheduled posts** across all channels; Typefully 10/month        |
| Threads        | Buffer `6b0894558541f09ecbb59444`, or Windsor `threads` `create_image_post`                    | shares Buffer queue cap                                                                    |
| Instagram      | Windsor `instagram` `create_image_post` / `create_carousel_post` / `create_video_post` (Reels) | account 17841457988656445                                                                  |
| TikTok         | Buffer `6b0890718541f09ecbb55674` or Windsor `tiktok_organic` `create_video_post`              | respect Direct Post limits                                                                 |
| YouTube Shorts | Windsor `youtube` `upload_video`                                                               | account 127000                                                                             |
| Telegram       | **none** — blocker                                                                             | prepare export (text + image) and mark slot `skipped` with reason, or owner connects a bot |

Windsor write actions change external state: they run only for slots in the approved plan within the existing
publishing authorisation. Buffer `dueAt` must be in the slot timezone with the right offset and in the future.
Do not delete or edit live posts without the owner's permission. No secrets in links or logs.
