# Фискальные документы и номенклатура: Первый ОФД

**Статус:** Core draft/read adapter, не merged, не deployed, без реального договора/ключа или первого чтения. Никакие фискальные документы клиента не загружены.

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

`packages/integration-runtime/src/first-ofd.ts` — изолированный read adapter **ещё без активации, сохранения и интерфейса**. Для production нужны отдельные tenant-bound таблицы и read API `fiscal_receipts` + `fiscal_receipt_items`, связь с источником и owner-consent; идемпотентный cursor по OFD insertedAt и audit/data provenance. Вложения кассовых/провайдерских чеков должны быть отдельным evidence, не суммой verifiedRevenue. Авторитетная связь с EACQ/торговым эквайрингом — по доказанным provider/reference IDs, **не сумма/близость времени**.

## Блокеры и приёмка

- [ ] Выяснить у владельца используемого им кассового/ОФД провайдера; Первый ОФД — **первый подтверждённый адаптер**, а не предположение об уже существующем аккаунте владельца. Получить API key и scope только через безопасную форму (никогда в чат/Obsidian).
- [ ] Уточнить банковский API/endpoint host у провайдера; docs используют placeholder universal-api-host. Успешно проверить на merchant-granted test; URL сейчас фиксирован на домене официальной веб-документации `https://universal-api.1-ofd.ru`, это **не подтверждение production API host**.
- [ ] Проверить API permission intervals на ККТ/организации, отсутствие pagination, задержки ФНС, отрицательные и частичные возвраты, локальное время кассы и clock skew; test fixtures в `first-ofd.test.ts` **не выполнены**.
- [ ] Сделать отдельное хранение чеков/товаров и UI, owner E2E; тесты TypeScript/Vitest/Postgres migration; deploy только после разрешения, без смешивания Core/Website/Mobile/Desktop.
