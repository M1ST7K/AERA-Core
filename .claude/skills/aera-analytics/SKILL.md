---
name: aera-analytics
description: Collect AERA social metrics from every platform (Windsor for Instagram, Threads, TikTok, YouTube; Buffer for X/Threads/TikTok) into the metrics registry at 1–3 h, 24 h, 72 h and 7 d windows, and build the week-1 report with KEEP/IMPROVE/TEST/STOP decisions. Use for analytics snapshots, performance questions and the weekly report.
---

# Analytics (spec §10, §11)

Unknown = `null`, never 0. Never pool different view definitions or sum platforms into one number.

## Snapshot run (daily, plus 1–3 h after X/Threads posts when possible)

Pull with `date_preset: "last_30dT"` and write `cf metrics:add <file.json>` (array of snapshots). Each snapshot:
`{platform, external_id, url, kind, format, publishedAt, takenAt, source, metrics{...}}`. The CLI assigns the
window (1-3h / 24h / 72h / 7d / off-window) and deduplicates.

| Platform  | Tool + fields                                                                                                                                                                                                                      | Map to                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Instagram | Windsor `instagram`: media_id, timestamp, media_type, media_permalink, media_reach, media_views, media_saved, media_shares, media_like_count, media_comments_count, media_follows, media_reel_avg_watch_time, media_reel_skip_rate | reach, views, saves, shares, likes, comments, follows, avgWatchSec (ms/1000), skipRatePct                             |
| Threads   | Windsor `threads`: post_id, post_timestamp, post_media_type, post_permalink, post_views, post_likes, post_replies, post_reposts, post_quotes, post_shares                                                                          | views, likes, comments, reposts, quotes, shares                                                                       |
| TikTok    | Windsor `tiktok_organic`: video_id, date, video_share_url, video_likes, video_comments, video_shares, video_reach, video_average_time_watched, video_total_time_watched                                                            | likes, comments, shares, reach, avgWatchSec                                                                           |
| YouTube   | Windsor `youtube`: video_title, date, views, engaged_views, average_view_duration, average_view_percentage, likes, shares, comments, subscribers_gained                                                                            | views, engagedViews, avgWatchSec, avgViewPct, likes, shares, comments, follows; stayedToWatchPct = null (not exposed) |
| X         | Buffer `list_posts` with `includeMetrics: true` (org 6b088eabf4430cdab68b48e9)                                                                                                                                                     | impressions, likes, comments, reposts, clicks; note `metricsUpdatedAt` lag ≤24 h                                      |
| Telegram  | no integration → all null, record the blocker                                                                                                                                                                                      |                                                                                                                       |

Use `metricsUpdatedAt`/fetch time as `takenAt` when the source lags, not the wall clock. Store AERA sign-ups only from
UTM/attribution data, never by guessing which post caused them.

## Report

`cf report --asof <ISO>` rewrites `reports/week-1.md` (same file each time). Schedule: preliminary 07.12 morning,
update after 72 h of the last episode (09.12 after 19:00 MSK), final after 7 days (13.12 after 19:00). Analyst prose for
sections 3–9 goes into `reports/week-1.notes.json` (keys: series, shorts, static, creative, economics, decisions,
experiments, proposal) — only from real data with links/timecodes; say where data is missing.
Compare like with like (platform, format, age window, length); report median, spread, n. 21 videos are exploratory;
three platforms of one video are not three experiments. No mid-week rule changes from short-term signals; propose
2–4 testable week-2 hypotheses with one variable, control, window, metric, decision rule and guardrails. Changes wait for
the owner's decision.
