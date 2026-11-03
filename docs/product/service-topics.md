# Автотеги обращений help desk

Обращение классифицируется моделью Cloud.ru Foundation Models (GigaChat-3-Pro, `gigachat.ts`)
по закрытому справочнику тем. Тема не выдумывается: если id нет в справочнике, теги остаются
пустыми.

## Справочник

`GET /v1/workspaces/:id/service/topics` (`service.read`) → `{ source, items[{id,label}] }`.
`source: "default"` — встроенный список; `"workspace"` — сохранённый владельцем.

`PUT /v1/workspaces/:id/service/topics` (`service.manage`): `{ topics }` из 1–30 пунктов
(`id` `^[a-z][a-z0-9_]{0,31}$`, `label` ≤ 40) или `{ topics: null }` — сброс к встроенному.

## Классификация

При `POST …/service/tickets` без `tags` Core вызывает модель. В текст модели телефоны и email
заменяются на `[phone]` / `[email]`. Ответ — JSON `{ "topicId": "<id>" }` только из справочника.
Успех: `tags: [label]`, `tagsOrigin: "ai"`, `topicId`. Неудача или «none» — теги пустые.

Ручные `tags` при создании или `PATCH` ставят `tagsOrigin: "user"`. Классификатор тогда не
вызывается.

Токены пишутся в журнал расхода как `ticket_classify` (не лимит тарифа Ask/звонков). Без
`CLOUDRU_API_KEY` автотег не ставится.

## Карточка

В DTO тикета: `tags`, `tagsOrigin` (`ai` | `user` | `null`), `topicId` (`string | null`).
