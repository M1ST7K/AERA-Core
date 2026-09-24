# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) — follow them exactly. Orchestration protocol and
current state: [.ai/ORCHESTRATION.md](.ai/ORCHESTRATION.md), [.ai/STATE.json](.ai/STATE.json),
[.ai/HANDOFF.md](.ai/HANDOFF.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.
