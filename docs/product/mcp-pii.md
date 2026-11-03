# MCP: персональные данные

По умолчанию MCP не отдаёт персональные данные. Владелец (или admin) включает уровень **по полю**:
`hidden` (нет в ответе / вырезано из текста), `mask` (`[email]` / `[phone]` / `И***`), `open`.

Поля: `email`, `phone`, `name`, `notes`, `contactId`.

- `GET /v1/workspaces/:id/mcp/pii` — любой участник workspace.
- `PUT /v1/workspaces/:id/mcp/pii` `{ fields }` — только owner/admin. Частичное тело: неуказанные
  поля остаются скрытыми (дефолт), не «как было», если записи ещё не было; при сохранении
  неуказанные в этом запросе поля сохраняют дефолт hidden, указанные меняются.

Каждый `tools/call` пишет audit `api_key.mcp_call` с `piiEmail`…`piiContactId`. Смена настроек —
`mcp.pii_settings_changed`. Инструменты только на чтение.
