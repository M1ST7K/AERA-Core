# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.

## AERA content factory

- Single source of requirements: Obsidian `M1ST7K/Obsidian` → `04 Знания/Контент-фабрика Claude.md`
  (pinned sha256 in `.claude/content-factory/config/factory.json`; check with
  `node .claude/content-factory/bin/cf.mjs spec:check`). Re-read it when the hash changes.
- For any AERA social-content work start with the `aera-content-factory` skill; it routes to
  `aera-trend-radar`, `aera-meme-lab`, `aera-visual-studio`, `aera-series-production`, `aera-publisher`,
  `aera-analytics` and the agents in `.claude/agents/`.
- Week 1 (30.11–06.12.2026) is a fixed baseline: the approved 21-episode series and the schedule are not
  changed without the owner. Every publish goes through the `cf` ledger (claim → API → confirm/fail).
- Knowledge persists in `.claude/content-factory/data/*` (committed); commit it at the end of each run.
