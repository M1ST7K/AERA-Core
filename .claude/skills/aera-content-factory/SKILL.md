---
name: aera-content-factory
description: Run the AERA Media content factory (Telegram, X, Threads, YouTube Shorts, TikTok; Instagram/Reels on legal hold) on the owner's V7 workbook under the docs/media canon. Use for any AERA media task — status, next materials, routing an ID through the editorial cycle, publishing an approved material, metrics. Routes to the eight AERA Media skills and to the execution layer (ledger, publisher, analytics).
---

# AERA Media — factory orchestrator (execution layer)

**Canon first.** Read `docs/media/MEDIA_BIBLE.md` and its four guides (VISUAL_BIBLE, EDITORIAL_POLICY,
PRODUCTION_PROTOCOL, COMMERCIAL_STRATEGY). Materials, slots and revisions live only in the owner's workbook
(current: `AERA_Media_Master_Plan_V7.xlsx`, mirrored read-only in `.claude/content-factory/plan/v7.json`;
check its sha256 in `config/factory.json → activePlan`). Never create a second calendar. If the workbook is not
in the session, ask for that file. The old Obsidian spec «Контент-фабрика Claude» still documents the ledger and
metrics mechanics; where it conflicts with `docs/media` (meme desk, hourly X/Threads, week-1 series), `docs/media`
and V7 win.

`cf` = `node .claude/content-factory/bin/cf.mjs` (from the AERA-Core root).

## Routing by ID

| Material                         | Method skills (in order)                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Post `P..`                       | aera-research-desk → aera-postcraft → aera-blind-edit → aera-commercial-proof (if a product claim)           |
| Short `S..` (30 s)               | aera-story-lab → aera-blind-edit → aera-commercial-proof → aera-magi-director (only after approval + budget) |
| Film `O..` (ORIGINALS, 90–120 s) | aera-magi-director on the approved V3 script only; plot/canon changes need the owner                         |
| Workbook, IDs, metrics, costs    | aera-content-ops (versioned copy, audit `tools/audit_workbook.py`)                                           |
| Full run on a range              | `/aera-content-cycle <workbook> <ID or range> <task>` (user-invoked)                                         |
| Publishing an approved file      | aera-publisher (ledger) · metrics: aera-analytics                                                            |

## Mandatory editorial cycle (recorded in `data/cycles.json`)

Create → critique as **SMM strategist** (why now, what we measure) → as **client** (real use, can I trust the
promise) → as **viewer** (why watch/read to the end, save, share, subscribe) → fix → recheck of the revised
version → visual QA of the actual exported file. Each critique names a locator and a concrete defect (or a reasoned
"no defect" note). Use separate subagents for critics where possible (`anti-cringe-reviewer`, `news-verifier`,
general-purpose blind readers); self-review is marked as such and never counts as acceptance.

```
cf cycle:round <ID> round.json --author <who>   # critiques{smm,client,viewer} + fix{revision,changes} + recheck
cf cycle:evidence <ID> ledger.json              # {evidence:[{claim,url,quote,status}], product:[{claim,proof,status}]}
cf cycle:qa <ID> qa.json                        # actual file, checks, result → sha256 pinned
cf cycle:approve <ID> --by owner --sha <sha> --evidence "<owner message>"   # only the owner's decision
cf cycle:release <ID>                           # RELEASE_READY if every gate passes
cf cycle:hold <ID> --reason .. --proposal ..    # after 3 rounds or a blocker
cf cycle:status [ID..]
```

Max three rounds per run; after that HOLD with a blocker and a proposed solution. Statuses follow
PRODUCTION_PROTOCOL: DRAFT → REVIEWED → APPROVED → PRODUCTION → RENDER_QA → RELEASE_READY → PUBLISHED → MEASURED.
The ledger refuses any V7 slot whose material is not RELEASE_READY.

## Hard rules

- No reposts/forwards of other authors (ledger blocks `route: curate`); no lore posts; no invented facts, studies
  or product capabilities; no template humour, staged "real" dialogues or pushy ads; no mandatory memes.
- Product proof only from real AERA screens: local fictional demo workspace (`pnpm dev:api` + desktop Vite with
  `VITE_AERA_AUTO_DEMO=1`, capture `tools/capture-aera-screens.mjs`), demo banner visible; never generated UI.
- No paid generation (Higgsfield MAGI-2 from 30.11 only within the owner's budget) and no publishing without a
  current explicit permission. Instagram/Reels on legal hold; VK removed; Dzen/VC unused.
- A subjective 10/10 is not proof; red CI is not a passed check.
- `published` only with a platform id/URL (`cf claim` → API → `cf confirm|fail`). Unknown metrics are `null`.
- Commit `.claude/content-factory/data/*` at the end of each run; update Obsidian
  «02 Проекты/AERA — Маркетинг и медиа/Сейчас.md», no dated notes.

## Older skills — scope since 28.11

`aera-meme-lab`, `aera-humor-engine`: tools for humour inside an approved short/post, not a separate meme quota.
`aera-static-editorial`: its meme-media quotas are superseded by EDITORIAL_POLICY; keep only its rights/visual
checks. `aera-trend-radar`: research input only ("не выбирать тему только за трендовость").
`aera-series-production`: the week-1 series was replaced by V7 shorts; use aera-story-lab / aera-magi-director.
`aera-visual-studio`: rendering helper under VISUAL_BIBLE (cream #f2eee6, ink #0b0c10, signal orange #ff805c).
