# AERA content factory — executable layer

Requirements live in one place: Obsidian `04 Знания/Контент-фабрика Claude.md`. This folder implements it:
registries (durable memory between sessions, versioned in Git), the `cf` CLI for scheduling and idempotent
publishing bookkeeping, a typography renderer, and tests for the failure scenarios of spec §12.

```bash
node .claude/content-factory/bin/cf.mjs spec:check            # pinned spec unchanged?
node .claude/content-factory/bin/cf.mjs status --date 2026-11-30
node .claude/content-factory/bin/cf.mjs next --hours 6
node .claude/content-factory/bin/cf.mjs report --asof 2026-12-07T07:00:00Z
node --test .claude/content-factory/test/cf.test.mjs          # 14 acceptance tests
python3 .claude/content-factory/render/card.py spec.json out/  # text visuals
```

| Path                                                               | Responsibility                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `config/factory.json`                                              | spec pin, workbook status, timezone, X/Threads hours, channel integrations and limits (ids only, no secrets) |
| `plan/week1.json`                                                  | approved week-1 grid: 21 episodes × 3 platforms, 7 morning + 7 evening themes                                |
| `data/ledger.json`                                                 | one record per slot: state machine, idempotency key, attempts, platform id/URL                               |
| `data/metrics.json`                                                | snapshots per post with source, time, window; unknown = null                                                 |
| `data/trends.json`                                                 | verified trend cards with expiry                                                                             |
| `data/taste.json`                                                  | Taste Engine: owner / editor / audience ratings, rules, stop signals                                         |
| `data/hooks.json`, `data/hypotheses.json`, `data/tools-watch.json` | Hook Lab, experiments, weekly tool review                                                                    |
| `reports/week-1.md`                                                | the single week-1 report, regenerated in place (`week-1.notes.json` holds analyst prose)                     |

These registries are business records the factory must remember across ephemeral sessions, so they are tracked
(unlike agent scratch state). Locks live in ignored `.state/`.
