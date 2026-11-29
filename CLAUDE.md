# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.

## AERA Media — единая точка входа

Для любой редакционной задачи AERA, включая Cowork scheduled tasks, **сначала прочитай [MEDIA_RUNBOOK](docs/media/MEDIA_RUNBOOK.md)**, затем вызови `aera-content-cycle`. Это единый действующий маршрут: Cowork, инструменты, роли, календарь, фото 0 кредитов, MAGI-2 по этапам, творческие согласования, хранение/recovery, quality gate и блокеры. Профильные руководства открывай по таблице §3, не применяй архивные правила вместо действующих. Обязательны фактические входы, discovery всех доступных Skills, подтверждённые модели и реальные evidence. Не создавай второй календарь или publisher, не открывай/изменяй Obsidian. Не трать средства и не публикуй без действующего допуска. Инженерные AGENTS.md и .ai/rules.md сохраняют приоритет.
