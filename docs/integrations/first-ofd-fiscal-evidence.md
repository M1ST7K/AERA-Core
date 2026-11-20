# Фискальные документы и номенклатура: Первый ОФД

**Статус:** Core draft #572: read adapter + tenant-bound PGlite/PostgreSQL schema + owner-only manual import/list/delete API, НЕ merged, НЕ deployed, без реального договора/ключа или первого чтения. Данных клиента пока не загружено. Связанный отдельный Website draft (номер после открытия PR) — экран ввода ключа с явным consent, шесть языков, чеки и товары. Не выдавать это за production.

## Проверенный источник

Официальная документация API сверки: https://universal-api.1-ofd.ru/api/guide

- Доступ только при подтверждённом разрешении организации; право **«Данные по чекам, включая номенклатуру»**, одновременно capabilities `universal-api.transactions` и `universal-api.nomenclature`. Только `Данные по чекам` скрывает товары. Не просить опциональные права на ФИО/ИНН кассира, покупателя или персональные данные.
- Клиент 1-ОФД использует `POST /api/auth` только для временного JWT, затем read-only `GET /api/rent/v2/{organisationKey}/permissions` и `GET /api/rent/v2/organisations/{organisationKey}/documents` по одной проверенной кассе `kkmRegId` и интервалу **fromInsDate/toInsDate UTC** максимум 7 суток (официальный максимум 30). Только фиксированный HTTPS origin; HTTP redirect запрещён.
- Типы: `ticket.operationType=1` продажа, `2` возврат прихода, `3` расход, `4` возврат расхода; финансовый факт фискализации **не равен эквайринговому payment**. `fnsFlcStatus=OK` отдельное подтверждение ФНС, отсутствующий/ERROR/WARNING не считается принятым без evidence.
- Суммы `ticket.totalSum` и `ticket.items[].price,sum` — **RUB, major units** → точные minor units без JS-float умножения; `quantity`, имя, НДС (код) сохраняются. **Не выводить SKU, которого нет в ответе**. Полная фискальная идентичность — комбинация `organisationKey+фискальный накопитель ФН+номер ФД+ФПД` (hash). Совпавшие суммы чеков никогда не означают дубликат.
- ДВА ВРЕМЕНИ: `documents[].transactionDate` — локальное время на кассе БЕЗ таймзоны; `documents[].insertedAt` — UTC время принятия ОФД. **Нельзя присваивать локальному времени Z/UTC** и считать временем оплаты OFD ingress. Для финансовых периодов нужна подтверждённая IANA timezone кассы и DST-acceptance.
- Из исходных документов **удаляются** buyerPhone/Email, cashier name/INN, коды маркировки, merchant addresses, original raw JSON; в результирующем типе только ФН/ФД/ФПД, касса, суммы, quantity/name, дата и статус. Номенклатура отсутствует => `null`/ошибка гранта, не пустой список под видом отсутствия продаж.
- **Полнота не доказана:** стандартный list documents не гарантирует показанный totalCount/cursor; клиент возвращает `coverage=unverified_no_pagination`, ограничивает тело 5 MiB и до 2 000 чеков, иначе ошибки. Никаких заявлений о «100% синхронизировано».

## Архитектурная граница

`packages/domain/src/records.ts::CanonicalRecord.attributes` не поддерживает `receipt.items[]`. Нельзя импортировать каждый чек как второй `payment`, иначе отдельные позиции потеряются, а банковская/эквайринговая продажа задвоится.

`packages/integration-runtime/src/first-ofd.ts` — изолированный read adapter. В `packages/db/src/schema.ts` добавлена **отдельная** таблица `fiscal_evidence_receipts` (PK workspace/source/provider ID, фискальная идентичность и `items` JSONB; без PII/raw docs), новая миграция `0127_fiscal_evidence_receipts` и repo `DrizzleFiscalEvidenceStore` с идемпотентным upsert, listing/cursor и owner revocation. В `apps/api/src/first-ofd-fiscal-routes.ts` POST `/workspaces/:id/fiscal/first-ofd/import` принимает one-shot key и explicit consent, GET `/receipts` возвращает 100 max/page и `coverage=unverified_no_pagination`, DELETE `/:sourceKey` удаляет данные только указанного workspace. Владелец должен обладать `integrations.manage`; source credential НЕ хранится (нельзя обещать фоновую постоянную синхронизацию). Активация **по умолчанию OFF**, только `AERA_FIRST_OFD_READ_ENABLED=true` и оператор-проверенный `AERA_FIRST_OFD_API_ORIGIN` на домене `*.1-ofd.ru`; пользовательский URL запрещён. Вся номенклатура — фискальное evidence, **никогда** в `payment` или проверенную выручку без авторитетной связи EACQ/торговых терминалов (не сумма/время). Для production всё ещё нужны подтверждённый host, owner consent/real first-read, encrypted credential storage если желательна регулярная авто-синхронизация, retention/audit, execution QA и API safety review.

## Блокеры и приёмка

- [ ] Выяснить у владельца используемого им кассового/ОФД провайдера; Первый ОФД — **первый подтверждённый адаптер**, а не предположение об уже существующем аккаунте владельца. Получить API key и scope только через безопасную форму (никогда в чат/Obsidian).
- [ ] Уточнить банковский API/endpoint host у провайдера; docs используют placeholder universal-api-host. Успешно проверить на merchant-granted test; URL сейчас фиксирован на домене официальной веб-документации `https://universal-api.1-ofd.ru`, это **не подтверждение production API host**.
- [ ] Оценить API permission intervals на ККТ/организации (в draft добавлен fail-closed grant interval check с осторожным 24h-margin при local без TZ), отсутствие pagination, задержки ФНС, отрицательные и частичные возвраты, локальное время кассы и clock skew; test fixtures в `first-ofd.test.ts` **не выполнены**.
- [x] Код отдельного хранилища фискального evidence и owner API с выборкой/удалением создан в **draft**; Website экран в отдельной ветке. Не считать выполненным E2E/релизом.
- [ ] **Миграции:** `0127` в #572 зависит от упорядочения с `0126_provider_request_gate` в ещё не merged Core #569; перед любым merge/release нужна явная проверка миграционного журнала и отсутствие пропуска `0126` (поздний merge с меньшим `when` может пропустить). Ни #569, ни #572 не merge автоматически.
- [ ] TypeScript/Vitest/PGlite/PostgreSQL migration, API authentication/tenant isolation, owner E2E (Website + Core), подтверждённый OFD API host и legitimate read. Production deploy только с прямым разрешением владельца; Mobile/Desktop не трогать.
