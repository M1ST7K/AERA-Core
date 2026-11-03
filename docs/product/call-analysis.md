# Разбор звонков

Запись звонка распознаётся и разбирается моделью: резюме, итог звонка, класс лида, возражения,
следующий шаг и риски. Распознавание использует Cloud.ru Whisper, разбор — GigaChat; оба шага
включаются серверным `CLOUDRU_API_KEY`. Без ключа записи могут быть приняты в очередь, но AI-разбор
не выполняется.

## Откуда берутся записи

### MANGO OFFICE — первый конкретный адаптер

AERA имеет отдельный адаптер MANGO OFFICE, реализованный по официальному API MANGO.

1. Владелец workspace подключает MANGO через
   `PUT /v1/workspaces/:workspaceId/telephony/mango` с правом `sales.manage`.
2. Перед сохранением AERA выполняет read-only проверку credentials через API баланса MANGO.
3. `apiKey` и `apiSalt` сохраняются только в штатном `CredentialVault` (AES-256-GCM); plaintext
   не попадает в telephony config, ответы API, audit или логи.
4. MANGO отправляет подписанное событие `record/added` в выданный AERA webhook path. AERA
   проверяет `vpbx_api_key` и `sign = sha256(api_key + json + api_salt)` до разбора payload.
5. В очередь сохраняются только `workspaceId`, `connectionId` и `recordingId` в opaque reference.
   Одноразовая ссылка на файл записи не сохраняется.
6. Фоновый worker расшифровывает credentials just-in-time, запрашивает свежую ссылку записи у
   фиксированного MANGO recording endpoint и принимает redirect только на
   `https://files.mango-office.ru`.

MANGO connection имеет тип `auxiliary`: подключение телефонии не расходует слот CRM/business
source. Поле MANGO `product_id` не считается идентификатором CRM-сделки без отдельного доказуемого
mapping, поэтому конкретный MANGO webhook не выдумывает `dealId`.

### Общий защищённый webhook для других телефоний

Сохраняется существующий контракт
`POST /v1/workspaces/:id/sales-operations/provider-events` с `x-aera-sales-token`. Он нужен для
других телефоний/интеграторов, которые уже умеют передавать ссылку на запись. Токен хранится только
как hash и сравнивается в constant time.

К событию `type: "call"` относятся поля:

| Поле              | Обязательно     | Что это                                                               |
| ----------------- | --------------- | --------------------------------------------------------------------- |
| `recordingUrl`    | да, для разбора | HTTPS-ссылка на файл записи, без credentials в URL                    |
| `externalCallId`  | желательно      | ID звонка; повтор события не создаёт второй разбор                    |
| `dealId`          | нет             | Реальный ID CRM-сделки, если вызывающая интеграция его знает          |
| `outcome`         | нет             | `answered` / `missed` / `voicemail` / `failed` / `busy` / `no_answer` |
| `durationSeconds` | нет             | Длительность звонка; короче 8 с — `empty` (`too_short`)               |

Запись разбирается только если владелец включил анализ в настройках телефонии. Иначе звонок
остаётся обычным событием, а AI-анализ не создаётся.

### Ручная загрузка

`POST /v1/workspaces/:id/call-analysis` (multipart): файл до 25 МБ (mp3, m4a, mp4, wav, webm),
`externalCallId`, правовое основание, срок хранения и подтверждение уведомления собеседника.
При наличии реальной связи можно передать `dealId`.

## Включение разбора записей телефонии

Действие `save_recording_analysis` в `POST /v1/workspaces/:id/sales-operations`
(право `sales.manage`, токен generic webhook при этом не меняется):

```json
{
  "action": "save_recording_analysis",
  "origin": "user",
  "recordingAnalysis": {
    "legalBasis": "consent",
    "retentionDays": 30,
    "noticeConfirmed": true
  }
}
```

`legalBasis`: `consent`, `contract` или `legitimate_interest`. `retentionDays`: от 1 до 90.
`noticeConfirmed: true` обязателен: владелец подтверждает, что собеседников предупреждают о записи
и AI-разборе. `"recordingAnalysis": null` выключает разбор.

MANGO webhook берёт legal basis, retention и подтверждение уведомления только из этой сохранённой
настройки. Он не доверяет этим полям из внешнего webhook payload.

## Скачивание и фоновая обработка

Запись скачивает background queue, а не обработчик webhook.

- Для MANGO в БД остаётся только opaque recording reference; worker получает новую одноразовую
  ссылку на каждой попытке.
- Для generic HTTPS-записей действует общий egress guard: только HTTPS и публичные адреса,
  повторная проверка адреса на каждом соединении, запрет user/password в URL, ограничение redirect.
- Файл ограничен 25 МБ и должен иметь разрешённый audio MIME/type.
- Временная недоступность источника повторяется очередью с backoff и лимитом попыток.
- После успешного скачивания исходная ссылка/reference больше не нужна. После STT бинарная запись
  удаляется из job; остаются transcript, структурированный анализ и контрольная сумма.
- Job проходит состояния `recording_pending → recording_available → transcribing → analyzing →
succeeded`; постоянная или исчерпанная ошибка переводит его в `failed`.
- Пустые звонки (автоответчик, гудки, сорванные, короче 8 секунд) помечаются `empty` **до** STT
  и LLM: нет transcript, нет выдуманного анализа, квота тарифа и Cloud.ru не вызываются. Если
  телефония уже передала `outcome` / длительность — запись даже не скачивается. WAV короче 8 с
  отсеивается после скачивания по заголовку; MP3 без длительности в событии идёт на STT как
  раньше.

## Что сохраняет AI-анализ

Для завершённого звонка сохраняются:

- transcript;
- краткое резюме;
- outcome;
- класс лида;
- возражения с evidence;
- следующий шаг с evidence;
- риски;
- модель STT/LLM и служебные timestamps.

API не придумывает выводы при неуспешном анализе: failed/pending/`empty` job остаётся с
фактическим статусом без искусственного summary. У `empty` в DTO есть `emptyReason`:
`too_short` | `voicemail` | `rings` | `dropped`.

## Где видно

- Список: `GET /v1/workspaces/:id/call-analysis`.
- Карточка сделки: `GET /v1/workspaces/:id/call-analysis?dealId=…` возвращает только разборы,
  где реальный `dealId` уже известен AERA.
- Статистика: `GET /v1/workspaces/:id/call-analysis/stats?days=7` — числа по received/analyzed/
  queued/failed/`empty`, `emptyShare` (доля отсеянных до STT; `null` если `received = 0`, не 0),
  outcomes, lead classes и наличию next step. В отчёте slice `call_analysis` та же доля.
- Scheduled report: slice `call_analysis`, `sliceId: calls`. Он использует тот же durable scheduler,
  что остальные сохранённые отчёты: daily/weekly/monthly, локальное время и timezone, dedup/retry,
  Telegram/MAX/email. Для вечернего отчёта создаётся daily subscription на нужное локальное время.
- В Telegram/MAX/email уходят только агрегаты. Transcript, evidence, возражения и summary остаются
  внутри AERA.

## Лимит тарифа

Разбор одного звонка тратит один ИИ-запрос тарифа, один раз, перед распознаванием. Если запросов
не осталось, разбор завершается с кодом `AI_REQUEST_LIMIT_REACHED`. Подробнее в
[ai-usage.md](ai-usage.md).

## Хранение и удаление

Каждый разбор хранится не дольше выбранного срока (1–90 дней), затем job удаляется вместе с
transcript и analysis. Удалить раньше можно вручную:
`DELETE /v1/workspaces/:id/call-analysis/:callId`.

Бинарная запись имеет более короткий жизненный цикл: после успешного STT она очищается и не ждёт
окончания retention периода текста/анализа.

## Требования к юридическим документам продукта

Перед включением функции у клиентов юридические документы AERA должны явно описывать как минимум:

- обработку записей телефонных разговоров и transcript по поручению клиента для распознавания и
  AI-анализа;
- используемых обработчиков/облачных провайдеров и применимые правила локализации данных;
- обязанность клиента иметь применимое правовое основание и уведомлять собеседников о записи и
  AI-анализе;
- настраиваемый retention 1–90 дней для transcript/analysis и возможность досрочного удаления;
- удаление бинарной записи после этапа распознавания;
- отсутствие transcript, summary, evidence и возражений в scheduled messenger/email report — туда
  передаются только агрегированные показатели.

Финальная юридическая формулировка в публичной политике/оферте требует отдельного согласования;
этот технический документ фиксирует поведение продукта и данные, которые юридический текст обязан
покрывать, но не выдаёт непроверенную юридическую консультацию за готовую норму.
