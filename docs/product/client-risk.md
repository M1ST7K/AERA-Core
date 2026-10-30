# Клиент в риске оттока

ТЗ 7 реализует детерминированный lifecycle клиента без black-box модели. AERA объединяет доступные факты из собственной книги продаж, help desk и customer lifecycle и относит клиента к одному из состояний: `onboarding`, `active`, `usage_drop`, `renewal`, `churn_risk`.

## Как определяется клиент

Клиентом считается CRM-компания или CRM-контакт без основной компании, к которому удалось привязать хотя бы один релевантный факт. Источник bootstrap не ограничен commerce: клиент может появиться только из обращения help desk, NPS или health evidence. Контакт с `primaryCompanyId` агрегируется в компанию.

Customer lifecycle subject имеет собственный `sub_*` ID и не считается CRM ID. NPS/health evidence участвует в churn risk только при явной однозначной связи subject с CRM через `attributes.crmCompanyId` либо `attributes.crmContactId`. Ссылка дополнительно проверяется по живой CRM-записи; contact link также проходит через `primaryCompanyId`. Health-факторы всех subjects, сведённых к одному CRM-клиенту, агрегируются до расчёта score.

NPS может быть сохранён без `subjectId`, но с `ticketId`. В этом случае AERA использует CRM-связь самого help-desk ticket как fallback, включая solved/closed ticket: обратная связь клиента не теряется только потому, что обращение уже закрыто. Если у feedback есть корректная subject→CRM связь, она имеет приоритет и ticket fallback не дублирует ответ.

## Состояния и причины риска

Приоритет состояний: `churn_risk` → `renewal` → `usage_drop` → `onboarding` → `active`.

Риск оттока формируется из наблюдаемых причин:

- счёт `issued`/`partially_paid` просрочен дольше настроенного порога;
- при активной подписке нет оплат дольше порога;
- оплаты снизились относительно предыдущего сопоставимого окна перед продлением квартальной/годовой подписки;
- число открытых обращений с просроченным resolution SLA достигло порога;
- последняя доступная NPS-оценка не выше настроенного значения;
- health score ниже порога;
- подписка недавно отменена и другой активной подписки нет.

Неизвестные данные сами по себе не считаются негативным сигналом. Оплаты в разных валютах не сравниваются между собой. Payment/refund history остаётся историческим фактом и после перевода исходного invoice в `void`; сам `void`/`draft` invoice при этом не используется как invoice-risk evidence.

## Правила workspace

Эффективные значения по умолчанию:

- onboarding: 30 дней;
- окно renewal: 30 дней;
- падение оплат: 50%;
- отсутствие оплат: 60 дней;
- просрочка счёта: 14 дней;
- breached tickets: 1;
- NPS: 6 и ниже;
- health: ниже 40.

Опциональные пороги можно отключить `null`. `onboardingDays` и `renewalDays` обязательны. Частичный PATCH изменяет только переданные правила; `{ "rules": null }` удаляет workspace override и возвращает defaults.

API:

- `GET /workspaces/:workspaceId/client-risk/rules` — эффективные правила (`workspace.read`);
- `PATCH /workspaces/:workspaceId/client-risk/rules` — изменить/reset правил (`workspace.update`);
- `GET /workspaces/:workspaceId/client-risk` — состояния, counts и список клиентов (`commerce.read`).

Изменение правил записывается в audit log. Настройки хранятся отдельно в `client_risk_settings`, migration `0060_client_risk_rules`.

## Сигнал и типовое действие

Production sweep выполняется периодически и fail-soft по workspace. При входе клиента в `churn_risk`:

1. если у CRM-клиента есть активный менеджер workspace, создаётся системная задача типа `call` и назначается этому менеджеру;
2. task намеренно не содержит CRM association/id, имя клиента или причины риска, потому что обычный Tasks API workspace-wide и не должен становиться обходом record-level CRM permissions; контекст остаётся в персонально отфильтрованном сигнале AERA;
3. если активного CRM-менеджера нет, unassigned workspace-visible task не создаётся; сигнал всё равно формируется, а task может быть создан позже в том же episode, когда активный менеджер появится;
4. создаётся cabinet/web-push сигнал для участников с `commerce.read`, которым разрешено видеть конкретную CRM-запись;
5. подключённый Telegram получает churn-risk alert через общий `extraAlerts` pipeline Telegram-уведомлений.

Web-push body ограничен 1024 UTF-8 bytes и обрезается по Unicode code points без разрыва surrogate pairs.

Идемпотентность строится на persistent risk episode. Повторные sweeps одного непрерывного episode используют тот же ключ и не создают вторую задачу. Recovery сохраняется; при следующем входе клиента в риск номер episode увеличивается и может быть создана новая задача/сигнал. Изменение набора причин без выхода из `churn_risk` само по себе новый episode не создаёт.

MAX и остальные каналы не дублируются отдельной реализацией в ТЗ 7: унификация всех сигналов через общую delivery abstraction относится к ТЗ 12.

## Privacy и record access

Record-level CRM permissions применяются до counts, pagination и доставки уведомления. Клиент, недоступный участнику по scope `own/team/none`, не раскрывается через client-risk API или каналы уведомлений даже в обезличенном виде: наружу не уходят его внутренний ID, причины риска или сам факт наличия сигнала.

Для Telegram имя физлица не выводится: контакт отображается как «Клиент — физлицо». Названия компаний и workspace HTML-экранируются. Системная manager task хранит только безопасное действие и owner, без CRM identity/association и risk reasons. Клиентские данные не отправляются во внешние AI/LLM-сервисы этим функционалом.

## Ограничения модели

Это rule-based lifecycle, а не статистический churn prediction. Health/NPS/SLA участвуют только когда соответствующие факты доступны и корректно связаны с CRM-клиентом. Источники и качество этих фактов остаются видимыми в соответствующих AERA-модулях; отсутствие факта не интерпретируется как риск.
