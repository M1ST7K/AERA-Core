---
name: aera-content-factory
description: Run the AERA content factory (X, Threads, Telegram, Instagram, Reels/TikTok/Shorts) under the single spec «Контент-фабрика Claude». Use for any AERA social-content task: daily run, week-1 test, status, blockers, schedule, what to publish next. Orchestrates the static editorial desk, trend, meme, visual, series, publisher and analytics skills.
---

# AERA content factory — orchestrator

**Single source of requirements:** Obsidian `M1ST7K/Obsidian` → `04 Знания/Контент-фабрика Claude.md`
(pinned sha256 in `.claude/content-factory/config/factory.json`; verify with
`node .claude/content-factory/bin/cf.mjs spec:check`). If the hash changed, re-read the spec before acting.
Skills and agents implement its sections; they never override it.

Priority: owner's latest direct decision → Excel sheet «План» (videos) and «Контент-план» (static)
→ working settings → spec → experimental ideas. Conflicts are recorded, not silently resolved.

## Start of every run (5 minutes, no exceptions)

1. `cf spec:check` and `cf status --date <today>`: read blockers, overdue slots, state per channel.
2. Read `config/factory.json`: timezone status, X/Threads hours, channel integrations.
3. Never restart the week: `cf schedule` only adds missing slots, it never resets existing ones.
4. Pick work from `cf next --hours 6`.

`cf` = `node .claude/content-factory/bin/cf.mjs` (from the AERA-Core root).

## Daily rhythm (spec §3 working mode)

| Time (slot timezone)         | Work                                                                                  | Skill                                  |
| ---------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------- |
| before 09:00                 | big trend review, freshness of reserves, prepare 10:00 morning post                   | aera-trend-radar, aera-visual-studio   |
| 09:00 / 13:00 / 19:00        | episode of the approved series on Reels + TikTok + Shorts                             | aera-series-production, aera-publisher |
| 10:00                        | morning post Telegram + Instagram: format chosen by the idea (§0.1), mostly one image | aera-static-editorial, aera-publisher  |
| before 18:00                 | trend refresh, «Мем дня» via meme protocol                                            | aera-meme-lab                          |
| 18:00                        | evening humor post Telegram + Instagram                                               | aera-publisher                         |
| every 30 min in active hours | X + Threads short post with image (only once hours are confirmed)                     | aera-meme-lab, aera-publisher          |
| daily                        | metric snapshots 1–3 h / 24 h / 72 h / 7 d                                            | aera-analytics                         |

## Hard rules

- Every original or remix joke goes through `aera-humor-engine` (12 stages, concepts in `data/humor.json`); the
  ledger blocks a humor slot without a passing `humor_id`. Curated reposts and morning educational posts skip it.
- Two desks: static posts go through `aera-static-editorial` (no series characters or styles, mostly single
  images, diversity gate); the video series goes through `aera-series-production`. Section 0.1 of the spec has
  priority over Excel formats for static posts.

- Week 1 (30.11–06.12.2026) is a baseline: do not change frequency, topics, characters, duration or format.
  The approved series is untouchable: 21 episodes in `plan/week1.json`; no substitutes, no extra lunch episode.
- Every static post on every channel has an image; video has a cover/first frame.
- `published` only with a platform id/URL. Every publish goes through `cf claim` → API → `cf confirm|fail`.
- No new paid services, no schedule or permission changes without the owner.
- Fiction is never presented as a real customer case; product claims are checked against real AERA features.
- Missing data is `null`, never `0`. Daily logs go to the ledger/metrics registries, never to dated Obsidian pages.
- Durable knowledge: commit `.claude/content-factory/data/*` on the working branch at the end of each run.

## Registries (`.claude/content-factory/`)

`config/factory.json` channels, limits, timezone · `plan/week1.json` episodes and static themes ·
`data/ledger.json` slot states · `data/metrics.json` snapshots · `data/trends.json` trend cards ·
`data/taste.json` Taste Engine · `data/hooks.json` Hook Lab · `data/hypotheses.json` · `data/tools-watch.json` ·
`reports/week-1.md` (+ `week-1.notes.json` for analyst sections).
