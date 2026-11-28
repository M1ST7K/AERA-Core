# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.

## AERA Media tasks only

For content tasks use the project skills in `.claude/skills/` (see its README).
Review every requested content ID, revise concrete defects and review the revised artifact again.
Do not treat self-review as independent acceptance. No automatic publishing, spend, or unrelated code changes.
