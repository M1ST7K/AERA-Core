# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.

## AERA Media tasks only

For content tasks, first read [MEDIA_BIBLE](docs/media/MEDIA_BIBLE.md) and its
four linked guides. Then use the project skills in
[.claude/skills](.claude/skills/README.md). Confirm the actual workbook, version,
IDs, approvals and budget. A named attachment is not an accessible file.
If missing, request the actual file; never recreate a second calendar.
These instructions apply to media tasks only; engineering rules still take precedence.
Review every requested content ID, revise concrete defects and review the revised artifact again.
Do not treat self-review as independent acceptance. No automatic publishing, spend, or unrelated code changes.

### Execution layer: content factory (`.claude/content-factory/`)

- Canon and method: `docs/media/*` and the eight editorial skills (`aera-content-cycle` is user-invoked:
  `/aera-content-cycle <workbook> <ID> <task>`). Materials, slots and revisions: the owner's workbook
  (current: AERA_Media_Master_Plan_V7.xlsx, mirrored read-only in `plan/v7.json`; never a second calendar).
  The older Obsidian spec «Контент-фабрика Claude» still describes ledger/metrics mechanics; where it
  conflicts with `docs/media` (meme desk, hourly X/Threads, week-1 series), `docs/media` and V7 win.
- Every material carries an editorial cycle record (`cf cycle:*`, `data/cycles.json`): create → SMM critique →
  client critique → viewer critique → fix → recheck → visual QA of the actual file; max three rounds per run,
  then HOLD with a blocker and a proposed fix. Statuses follow PRODUCTION_PROTOCOL; APPROVED is the owner's.
- The ledger (`cf claim → API → cf confirm/fail`) publishes only RELEASE_READY materials inside an explicit
  permission. No reposts of other authors, no lore posts, no paid generation without the owner's budget.
- Knowledge persists in `.claude/content-factory/data/*` (committed); commit it at the end of each run.
