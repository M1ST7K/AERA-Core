# Т-Банк интернет-эквайринг — независимый merchant source (Core #568)

**Статус:** draft, default OFF, не merged и не deployed. Это не T-API выписки и не клиент подписок AERA.

## Безопасность

- Интернет-эквайринг использует свои TerminalKey и merchantPassword, отдельно от ключей биллинга AERA. Пароль и известный реальный proofPaymentId доступны только через tenant-bound encrypted vault; никакого хранения в GitHub, API ответах, URL и логах.
- **Принципиальный риск:** merchantPassword может разрешать банковские write-методы вне кода AERA, поэтому наличие его в vault **не означает** минимальные права на чтение. API подключений и приём нотификаций по умолчанию выключены: AERA_TBANK_EACQ_MERCHANT_READ_ENABLED должен быть true только после отдельного security review и явного согласия owner. Без этого не публиковать и не разворачивать.
- Коннектор выполняет только read-only по смыслу POST на фиксированный адрес банка https://securepay.tinkoff.ru/v2/GetState для известного PaymentId с банковской подписью. Не содержит Init/Confirm/Cancel или денежных переводов. Проверяет точное совпадение TerminalKey/PaymentId в ответе. Без доказанного merchant PaymentId источник не активируется.
- Банк должен направлять свои нотификации на вручную разрешённый им NotificationURL. Входящая подпись SHA-256 проверяется по корневым примитивам+Password; вложенные Data/Receipt в ней не участвуют. Тело не более 16 KB. Нельзя сохранять PAN, email и вложенные фискальные данные. Устаревший подписанный статус сверяется с GetState, не применяется сам по себе; при успешном сохранении ответ банку — plain text OK.
- GetState не умеет получать все неизвестные PaymentIds. История до настройки NotificationURL недоступна и должна быть отмечена **unknown**, не нулём. Реальный банковский статус CONFIRMED без удостоверенного провайдером времени не входит в периодическую verified revenue (observed webhook timestamp не доказывает дату продажи). Рефанды и частичные возвраты не превращать в выручку.
- Вебхуки НЕ заменяют фискальные чеки ФН/ФД/ФПД или товарную номенклатуру. Для них отдельная касса/ОФД. Существующие источники можно удалить обычным DELETE connections/:id с удалением credential из vault; kill switch закрывает и приём старых вебхуков.

## Блокеры выпуска

1. Targeted TypeScript/ESLint/модульные тесты tbank-eacq.test.ts и реальный merchant GetState first-read — **не запускались**.
2. Owner-approved security review привилегий merchantPassword; поиск узкого read-only proxy/merchant relay предпочтительнее хранения полномочного ключа.
3. Банк должен подтвердить NotificationURL/whitelist. Проверить реальную подписанную нотификацию, plain OK, идемпотентность, задержки, refund, отсутствие клиентских PII в сырой записи.
4. Достоверная дата оплаты и historical export + сверка payout/settlement необходимы, прежде чем показывать verifiedRevenue и полноту. До этого не выдавать код за полный импорт.
5. Website UI — отдельно в Website-only PR после готового backend контракта. Production — только с разрешения владельца.

Документация банка:
- https://developer.tbank.ru/eacq/intro/developer/notification
- https://developer.tbank.ru/eacq/intro/developer/token
- https://developer.tbank.ru/eacq/api/get-state
- https://developer.tbank.ru/eacq/scenarios/notification/
