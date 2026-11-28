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
- Active plan: AERA Media Master Plan V7 (30.11.2026–04.01.2027, `.claude/content-factory/plan/v7.json`). Owner
  28.11: V7 replaces the week-1 series and the hourly X/Threads grid; no VK/Dzen/VC; video on Higgsfield from 30.11;
  product proofs only from real AERA screens (local fictional demo workspace, banner visible). Calendar changes need
  the owner. Every publish goes through the `cf` ledger (claim → API → confirm/fail); calibration mode = owner
  approval per material. Other authors' posts are research only — never reposted.
- Knowledge persists in `.claude/content-factory/data/*` (committed); commit it at the end of each run.
