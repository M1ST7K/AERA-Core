# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.
