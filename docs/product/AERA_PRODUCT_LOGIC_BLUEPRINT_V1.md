# AERA PRODUCT LOGIC BLUEPRINT v1

Status: **Canonical source of truth**  
Adopted: 2026-09-29  
Scope: website, backend, web app, desktop app, workers, billing, integrations, onboarding, entitlements, notifications, audit and admin.

Implementation ledger: [AERA_IMPLEMENTATION_STATUS.md](AERA_IMPLEMENTATION_STATUS.md)  
Architecture map: [AERA_ARCHITECTURE_MAP.md](AERA_ARCHITECTURE_MAP.md)

This document defines the product/business lifecycle that all future implementation must follow.
If implementation needs to deviate from this blueprint, the deviation requires an ADR before code is merged.

---

## 0. Цель архитектуры

AERA должна иметь единую систему:

```text
Website
   │
   ├── Registration
   ├── Login
   ├── Pricing
   └── Checkout
          │
          ▼
┌──────────────────────────────┐
│         AERA Backend         │
│                              │
│ Identity                     │
│ Organizations                │
│ Memberships                  │
│ Onboarding                   │
│ Billing                      │
│ Entitlements                 │
│ Integrations                 │
│ Analytics                    │
│ Notifications                │
│ Audit                        │
│ Admin                        │
└─────────────┬────────────────┘
              │
       ┌──────┴──────┐
       ▼             ▼
   Web App        Desktop App
```

Главное правило:

- User != Organization
- Payment != Access
- Plan != Entitlements
- CRM connection != Paid CRM slot

## 1. USER

Физический пользователь AERA.

```text
User
id
email
email_verified_at
password_hash
first_name
last_name
status
created_at
updated_at
```

Статусы:

- ACTIVE
- BLOCKED
- DELETED

Данные бизнеса не должны принадлежать непосредственно User.

## 2. ORGANIZATION / WORKSPACE

Все коммерческие данные принадлежат Workspace.

```text
Organization
id
name
owner_user_id
status
created_at
updated_at
```

Один User потенциально может иметь несколько Workspace.

На MVP интерфейс может показывать только одну организацию, но архитектура должна поддерживать несколько.

## 3. MEMBERSHIP

Связь пользователя и организации.

```text
OrganizationMember
id
organization_id
user_id
role
status
invited_at
joined_at
```

Роли:

- OWNER
- ADMIN
- MEMBER

OWNER:

- billing
- удаление workspace
- управление подпиской
- управление сотрудниками
- интеграции

ADMIN:

- интеграции
- аналитика
- настройки
- сотрудники

MEMBER:

- аналитика
- dashboard
- reports

Permissions в коде не должны проверяться через `if role === "ADMIN"`.
Нужен централизованный authorization layer.

## 4. РЕГИСТРАЦИЯ

Маршрут: `/register`

Поля:

- Email
- Пароль
- Имя

После отправки: `POST /auth/register`

Backend:

1. Нормализует email.
2. Проверяет существующий аккаунт.
3. Валидирует пароль.
4. Hash password.
5. Создаёт User.
6. Создаёт verification token.
7. Отправляет письмо.
8. Создаёт audit event.

Не создавать полноценную активную subscription на этапе регистрации.

## 5. EMAIL VERIFICATION

После регистрации:

```text
/register
↓
/verify-email
```

Email содержит одноразовую ссылку, например `/verify-email?token=...`.

Backend: `POST /auth/verify-email`.

Token:

- одноразовый;
- ограниченный срок действия;
- после использования инвалидируется.

После подтверждения:

`User.email_verified_at = timestamp`

Затем: `/create-workspace`.

## 6. LOGIN

Маршрут: `/login`

Backend: `POST /auth/login`

На успешной авторизации создаётся Session, а не просто бесконечный JWT.

## 7. SESSION SYSTEM

```text
sessions
id
user_id
refresh_token_hash
device_id
ip_hash
user_agent
created_at
last_used_at
expires_at
revoked_at
```

Web:

- Secure
- HttpOnly
- SameSite cookie

Access token короткоживущий.

Refresh token:

- rotation
- reuse detection
- revoke

## 8. DEVICE MANAGEMENT

Будущий экран: `/settings/security`.

Пользователь сможет видеть активные устройства/браузеры, последнюю активность и:

- завершить конкретный сеанс;
- выйти на всех устройствах.

## 9. PASSWORD RESET

Flow:

```text
/login
↓
Забыли пароль?
↓
/forgot-password
↓
email
↓
/reset-password
```

Backend:

- `POST /auth/password-reset/request`
- `POST /auth/password-reset/confirm`

После смены пароля желательно инвалидировать остальные активные refresh sessions.

## 10. WORKSPACE CREATION

После подтверждения email: `/create-workspace`.

Минимально спрашиваем название компании.

После создания:

- Organization
- OrganizationMember OWNER
- OnboardingState

## 11. ONBOARDING

AERA не должна показывать пустой Dashboard новому пользователю.

```text
Workspace создан
      ↓
Выберите CRM
      ↓
Подключение
      ↓
Connection Test
      ↓
Настройка mapping
      ↓
Настройка статусов
      ↓
Первичная синхронизация
      ↓
Проверка данных
      ↓
Dashboard
```

Flow должен соответствовать уже существующему master-flow AERA.

## 12. ONBOARDING STATE

```text
onboarding_progress
organization_id
current_step
crm_selected
connection_completed
mapping_completed
statuses_completed
initial_sync_completed
completed_at
```

Состояния:

- WORKSPACE_CREATED
- CRM_SELECTED
- CRM_CONNECTED
- MAPPING_REQUIRED
- MAPPING_COMPLETED
- SYNCING
- READY

Frontend не должен сам угадывать экран. Backend возвращает `currentStep`.

## 13. TRIAL

7-дневный trial начинается после первой реально работающей CRM.

Регистрация != Trial start.

Trial начинается при событии `FIRST_INTEGRATION_ACTIVATED`, когда:

- CRM успешно подключена;
- connection test успешен;
- AERA получила необходимые данные.

Тогда устанавливаются `trial_started_at` и `trial_ends_at`.

## 14. ANTI-ABUSE TRIAL

Trial нельзя бесконечно получать через создание/удаление workspace.

```text
TrialGrant
id
user_id
organization_id
started_at
ended_at
source
```

Правила выдачи централизованы.

## 15. PRICING

Тарифы AERA:

- 2 990 ₽
- 6 990 ₽
- 14 990 ₽

Цена никогда не должна существовать только во frontend.

```text
Plan
START
BUSINESS
PRO

PlanPrice
plan_id
currency
amount
billing_period
active_from
active_until
```

Старые подписки не должны ломаться при смене публичной цены.

## 16. SUBSCRIPTION

```text
subscriptions
id
organization_id
plan_id
status
current_period_start
current_period_end
trial_start
trial_end
cancel_at_period_end
canceled_at
provider_customer_id
provider_subscription_id
created_at
updated_at
```

Статусы:

- NONE
- TRIALING
- ACTIVE
- PAST_DUE
- GRACE_PERIOD
- CANCELED
- EXPIRED

## 17. ADD-ONS

Дополнительные CRM не должны быть жёстко частью основной Subscription.

Использовать `subscription_items`, например:

- BASE_PLAN BUSINESS
- CRM_SLOT × 3

В будущем:

- AI package
- дополнительные пользователи
- исторические данные
- API
- дополнительное хранилище

## 18. CRM SLOT

Разделять Integration и IntegrationSlot.

```text
integration_slots
id
organization_id
subscription_item_id
status
assigned_integration_id
created_at
```

Статусы:

- AVAILABLE
- OCCUPIED
- SUSPENDED

## 19. CRM CONNECTION

```text
integrations
id
organization_id
provider
name
status
credentials_reference
connected_at
last_sync_at
last_success_at
created_at
updated_at
```

Статусы:

- CREATED
- AUTHORIZING
- CONNECTED
- SYNCING
- ACTIVE
- DEGRADED
- AUTH_REQUIRED
- ERROR
- DISCONNECTED

## 20. CREDENTIAL STORAGE

OAuth tokens/API secrets CRM нельзя хранить plaintext.

Integration хранит только `credentials_reference`.
Секреты находятся в защищённом secret/encrypted storage.
В обычный API response секреты не возвращаются.

## 21. CONNECT CRM FLOW

```text
/settings/integrations
↓
Добавить CRM
↓
выбор provider
↓
authorization
↓
connection test
↓
создание Integration
↓
назначение IntegrationSlot
↓
initial sync
↓
ACTIVE
```

API:

- `GET /integrations/providers`
- `POST /integrations`
- `POST /integrations/:id/connect`
- `POST /integrations/:id/test`
- `POST /integrations/:id/sync`
- `DELETE /integrations/:id`

## 22. SYNC JOBS

CRM sync не выполняется внутри HTTP request.

Frontend вызывает `POST /integrations/:id/sync`, backend создаёт SyncJob, worker выполняет работу.

```text
sync_jobs
id
organization_id
integration_id
type
status
started_at
finished_at
error_code
error_message
attempt
```

Статусы:

- QUEUED
- RUNNING
- SUCCEEDED
- FAILED
- CANCELED

## 23. CHECKOUT

`/pricing → checkout`.

Frontend отправляет выбор, например:

```json
{
  "plan": "BUSINESS",
  "addons": {
    "crmSlots": 3
  }
}
```

Backend:

- проверяет доступный plan;
- считает итоговую стоимость;
- создаёт CheckoutAttempt;
- создаёт payment session у provider;
- возвращает redirect URL.

Frontend никогда не задаёт доверенную сумму.

## 24. PAYMENT SUCCESS

После оплаты provider возвращает на `/billing/result`.

Этот экран **не активирует подписку**.
Он показывает «Проверяем оплату...» и читает `GET /billing/checkout/:id/status`.

## 25. WEBHOOK = SOURCE OF TRUTH

Только backend webhook подтверждает платёж.

```text
Payment Provider
      ↓
POST /webhooks/payment-provider
      ↓
verify signature
      ↓
store webhook
      ↓
idempotency check
      ↓
process event
      ↓
Payment SUCCEEDED
      ↓
Subscription ACTIVE
      ↓
Entitlements recalculated
```

Success URL ничего не активирует.

## 26. WEBHOOK EVENTS

```text
webhook_events
id
provider
provider_event_id
type
payload
received_at
processed_at
status
error
attempts
```

`provider_event_id UNIQUE`.

Повторный webhook обрабатывается один раз.

## 27. PAYMENT

```text
payments
id
organization_id
subscription_id
provider_payment_id
amount
currency
status
created_at
paid_at
failed_at
```

Статусы:

- PENDING
- PROCESSING
- SUCCEEDED
- FAILED
- CANCELED
- REFUNDED
- PARTIALLY_REFUNDED

## 28. PAYMENT ATTEMPTS

Отдельная сущность `payment_attempts`: один invoice может иметь несколько неудачных попыток и последующую успешную.

## 29. ENTITLEMENTS

Центральный слой доступа AERA.

Пример:

```json
{
  "analytics.dashboard": true,
  "analytics.advanced": true,
  "crm.integrations.max": 3,
  "exports.enabled": true,
  "team.maxMembers": 10,
  "api.enabled": false
}
```

Frontend: `GET /me/entitlements`.

Frontend checks — UI. Backend checks — security.

## 30. ENTITLEMENT SOURCES

Entitlement может появиться из:

- plan
- addon
- trial
- promotion
- manual grant
- enterprise agreement

```text
EntitlementGrant
organization_id
key
value
source_type
source_id
starts_at
ends_at
```

## 31. DASHBOARD ACCESS

Backend возвращает `accessMode`:

- FULL
- READ_ONLY
- BLOCKED

Frontend не выводит это самостоятельно из дат платежа.

## 32. SUBSCRIPTION FAILURE

При неудачном автосписании ACTIVE → PAST_DUE.

Не отключать приложение мгновенно.
Показывать понятный banner о необходимости обновить способ оплаты.

## 33. GRACE PERIOD

После PAST_DUE → GRACE_PERIOD.

Dashboard и существующие данные доступны; новые платные действия могут ограничиваться.

## 34. EXPIRED

После grace period → EXPIRED.

Рекомендуемый UX:

- Dashboard READ ONLY
- исторические данные доступны
- Billing доступен
- Account settings доступны
- CRM settings ограниченно доступны
- новые SyncJobs запрещены
- новые integrations запрещены

Главный CTA: «Возобновить подписку».

## 35. CANCELLATION

Cancel не удаляет подписку немедленно.

`cancel_at_period_end = true`; subscription остаётся ACTIVE до `current_period_end`.

## 36. RESUME

До конца периода можно отменить запланированную отмену:

`POST /billing/subscription/resume`

→ `cancel_at_period_end = false`.

## 37. PLAN UPGRADE

`POST /billing/subscription/change-plan`.

Prorating выполняет billing provider, если он его поддерживает. AERA не придумывает собственную финансовую арифметику поверх provider.

## 38. PLAN DOWNGRADE

Downgrade безопаснее применять со следующего billing period.

Если новый план разрешает меньше CRM, до конца текущего периода текущие интеграции остаются активны; перед применением downgrade пользователь выбирает, какие останутся.

## 39. BILLING PAGE

`/settings/billing` показывает:

- текущий тариф
- цену/период
- статус
- следующее списание
- использование CRM slots
- способ оплаты
- историю платежей
- смену тарифа
- CRM slots
- отмену подписки

## 40. PAYMENT HISTORY

`/settings/billing/history`

Backend: `GET /billing/payments`.

Каждая запись: дата, описание, сумма, статус, документ.

## 41. PROFILE

`/settings/profile`:

- Имя
- Фамилия
- Email
- Язык
- Часовой пояс

Смена email запускает new email verification.

## 42. SECURITY

`/settings/security`:

- сменить пароль
- активные устройства
- выйти на других устройствах
- 2FA позже

## 43. COMPANY SETTINGS

`/settings/company`:

- Название
- Timezone
- Currency
- Workspace preferences

## 44. TEAM

`/settings/team`

Flow: invite → email invitation → accept → OrganizationMember.

```text
organization_invites
id
organization_id
email
role
token_hash
expires_at
accepted_at
created_by
```

## 45. DESKTOP AUTH

Desktop не имеет отдельную систему аккаунтов.

Flow:

```text
Desktop
↓
Открывает browser
↓
AERA Login
↓
Authorization
↓
Authorization Code
↓
Desktop
↓
Token exchange
```

Использовать PKCE. Desktop не получает пароль.

## 46. NOTIFICATIONS

Отдельный модуль notifications.

События:

- trial ending
- payment failed
- subscription expired
- CRM disconnected
- CRM auth required
- sync failed
- invitation
- security alert

Каналы позже:

- in-app
- email
- Telegram
- push

## 47. NOTIFICATION PREFERENCES

```text
notification_preferences
user_id
type
email_enabled
in_app_enabled
```

Некоторые security-уведомления отключать нельзя.

## 48. AUDIT LOG

```text
audit_logs
id
organization_id
actor_user_id
action
entity_type
entity_id
metadata
ip_hash
created_at
```

Примеры:

- USER_LOGIN
- USER_LOGOUT
- CRM_CONNECTED
- CRM_DISCONNECTED
- PLAN_CHANGED
- SUBSCRIPTION_CANCELED
- ROLE_CHANGED
- ADMIN_ENTITLEMENT_GRANTED

## 49. ADMIN PANEL

Внутренняя панель AERA.

Поиск:

- user
- email
- organization
- subscription
- payment
- integration

Страница организации:

- Account status
- Plan
- Subscription
- Trial
- Entitlements
- CRM integrations
- Sync status
- Last errors
- Payments
- Audit log

## 50. ADMIN ACTIONS

Допустимые операции:

- Grant trial extension
- Grant temporary entitlement
- Force entitlement refresh
- Retry webhook
- Retry sync
- Disable integration
- Suspend organization

Каждая операция → audit log.

## 51. SUPPORT MODE

Support не входит напрямую под аккаунтом пользователя.

Будущий impersonation:

- временная support session
- баннер SUPPORT MODE
- обязательная причина
- audit log
- ограниченный TTL

## 52. ERROR MODEL

Все API ошибки имеют формат:

```json
{
  "error": {
    "code": "CRM_AUTH_REQUIRED",
    "message": "CRM requires reauthorization",
    "requestId": "..."
  }
}
```

Не передавать пользователю SQL error, stack trace, OAuth secret, internal path.

## 53. DOMAIN ERROR CODES

Примеры:

- AUTH_INVALID_CREDENTIALS
- EMAIL_NOT_VERIFIED
- ORGANIZATION_NOT_FOUND
- PERMISSION_DENIED
- TRIAL_EXPIRED
- SUBSCRIPTION_REQUIRED
- SUBSCRIPTION_PAST_DUE
- PAYMENT_FAILED
- CRM_SLOT_REQUIRED
- CRM_AUTH_REQUIRED
- CRM_CONNECTION_FAILED
- SYNC_ALREADY_RUNNING
- SYNC_FAILED

## 54. OBSERVABILITY

Каждый request получает `request_id`.

Каждый background job — `job_id`.
Каждый payment — `payment_id`.
Каждый webhook — `event_id`.

Путь User → API → webhook → payment → entitlement должен быть восстанавливаем.

## 55. IDEMPOTENCY

Обязательна для:

- checkout creation
- subscription operations
- webhook processing
- CRM connection
- initial sync
- manual retries

`POST /billing/checkout` принимает `Idempotency-Key`.

## 56. CONCURRENCY

Защищаться от:

- double-click оплатить
- параллельных webhook
- двух CRM, занимающих последний slot
- двух sync одновременно

Использовать DB transaction, unique constraints, row locking там, где необходимо.

## 57. DATA OWNERSHIP

Практически каждая бизнес-таблица содержит `organization_id`.

Это относится к orders, customers, integrations, analytics, reports, billing и т.д.

## 58. API STRUCTURE

Рекомендуемая структура:

- `/api/v1/auth/*`
- `/api/v1/me/*`
- `/api/v1/organizations/*`
- `/api/v1/onboarding/*`
- `/api/v1/integrations/*`
- `/api/v1/sync/*`
- `/api/v1/analytics/*`
- `/api/v1/billing/*`
- `/api/v1/notifications/*`
- `/api/v1/admin/*`

## 59. BACKEND STRUCTURE

Не микросервисы.

Modular Monolith:

```text
backend/
modules/
  auth/
  users/
  organizations/
  onboarding/
  billing/
  entitlements/
  integrations/
  analytics/
  notifications/
  audit/
  admin/
workers/
  integrations/
  analytics/
  notifications/
shared/
  db/
  errors/
  security/
  logging/
  events/
```

В текущем monorepo эти boundaries реализуются через существующие apps/packages, без бессмысленного физического перемещения работающего кода.

## 60. EVENT SYSTEM

Внутренние domain events:

- USER_REGISTERED
- EMAIL_VERIFIED
- ORGANIZATION_CREATED
- INTEGRATION_CONNECTED
- INTEGRATION_AUTH_REQUIRED
- INITIAL_SYNC_COMPLETED
- TRIAL_STARTED
- TRIAL_ENDING
- TRIAL_EXPIRED
- PAYMENT_SUCCEEDED
- PAYMENT_FAILED
- SUBSCRIPTION_ACTIVATED
- SUBSCRIPTION_CANCELED
- SUBSCRIPTION_EXPIRED
- ENTITLEMENTS_CHANGED

Modules взаимодействуют через domain events, а не хаотичные cross-module calls.

## 61. FRONTEND ROUTE GUARDS

Централизованные Guards:

- GuestGuard
- AuthGuard
- VerifiedEmailGuard
- WorkspaceGuard
- OnboardingGuard
- EntitlementGuard
- SubscriptionGuard
- AdminGuard

Например `/app/analytics` требует AUTHENTICATED + WORKSPACE + ONBOARDING_READY + `analytics.dashboard = true`.

## 62. BACKEND AUTHORIZATION

Frontend Guard не является security.

Каждый backend endpoint повторно проверяет:

- session
- organization membership
- role/permission
- entitlement

## 63. APPLICATION BOOTSTRAP

Frontend не делает 15 несвязанных запросов.

`GET /bootstrap` возвращает агрегат:

```json
{
  "user": {},
  "organization": {},
  "membership": {},
  "subscription": {},
  "entitlements": {},
  "onboarding": {},
  "notifications": {}
}
```

## 64. GLOBAL STATE MACHINE

```text
ANONYMOUS
      │
      ▼
REGISTERED_UNVERIFIED
      │
      ▼
VERIFIED
      │
      ▼
WORKSPACE_REQUIRED
      │
      ▼
ONBOARDING
      │
      ▼
TRIAL
      │
 ┌────┴─────┐
 ▼          ▼
ACTIVE     EXPIRED
 │
 ▼
PAST_DUE
 │
 ▼
GRACE_PERIOD
 │
 ├──────────► ACTIVE
 │
 ▼
EXPIRED
```

## 65. CRM STATE MACHINE

```text
CREATED
   │
   ▼
AUTHORIZING
   │
   ▼
CONNECTED
   │
   ▼
SYNCING
   │
   ▼
ACTIVE
```

Auth error: ACTIVE → AUTH_REQUIRED → reauthorization → ACTIVE.

Technical error: ACTIVE → DEGRADED → retry → ACTIVE.

## 66. SUBSCRIPTION STATE MACHINE

```text
NONE
 │
 ▼
TRIALING
 │
 ├──────────────► EXPIRED
 │
 ▼
ACTIVE
 │
 ├── cancel ───► CANCELED_AT_PERIOD_END
 │
 ▼
PAST_DUE
 │
 ▼
GRACE_PERIOD
 │
 ├──────────────► ACTIVE
 │
 ▼
EXPIRED
```

`CANCELED_AT_PERIOD_END` логически хранится как ACTIVE + `cancel_at_period_end = true`.

## 67. DATA RETENTION

Subscription expired/canceled не удаляет данные.

Удаление данных — отдельное действие Delete workspace.

## 68. DELETE WORKSPACE

Опасная операция:

Settings → Delete workspace → warning → reauthentication → confirmation → soft-delete/deletion workflow.

Не выполнять мгновенный `DELETE FROM organizations`.

## 69. SOFT DELETE

Для ключевых сущностей желательно `deleted_at`.

## 70. DATA ISOLATION

Ни один query бизнес-данных не выполняется без organization/workspace scope.

Lookup должен включать id + organization scope.

## 71. RATE LIMITING

Обязателен минимум на:

- login
- registration
- password reset
- email verification resend
- payment creation
- CRM connection

## 72. SECURITY EVENTS

Отдельно логировать:

- repeated login failures
- refresh token reuse
- suspicious reset attempts
- workspace deletion
- billing owner changes

## 73. USER-FACING EMPTY STATES

Не `No integrations found`.

Нужен action-oriented empty state с объяснением и CTA.

Это относится к integrations, reports, team, payments, notifications.

## 74. LOADING STATES

Для длинных процессов frontend показывает реальный backend status, а не искусственный timer/spinner.

## 75. BACKGROUND PROCESS UX

Первая синхронизация должна показывать реальные этапы/progress и позволять закрыть страницу.

## 76. RETRIES

Retry управляемый: ограниченные автоматические attempts → FAILED → manual retry.

## 77. PAYMENT EDGE CASES

Обрабатывать:

- закрытую страницу оплаты
- success при закрытом browser
- webhook до redirect
- webhook после redirect
- duplicate webhook
- pending
- failed
- provider-side cancel
- renewal failure
- refund

## 78. CRM EDGE CASES

Обрабатывать:

- OAuth revoked
- provider unavailable
- rate limit
- wrong credentials
- token expired
- schema changed
- partial sync
- duplicates
- deleted provider records
- timeout
- simultaneous syncs

## 79. ACCOUNT EDGE CASES

Обрабатывать:

- email already registered
- expired verification link
- reused verification link
- expired reset
- blocked user
- deleted workspace
- accepted invite
- expired invite

## 80. BILLING EDGE CASES

Обрабатывать:

- active subscription + stale entitlement
- payment succeeded + webhook processing failed
- public plan removed
- legacy price
- downgrade below current CRM usage
- manual extension
- refund
- chargeback

Billing и Entitlements разделены.

## 81. ENTITLEMENT REFRESH

После subscription/payment/trial/manual/addon changes публикуется `ENTITLEMENTS_CHANGED` и effective entitlements пересчитываются.

## 82. FEATURE FLAGS

Feature Flag != Entitlement.

Feature Flag отвечает за rollout функции.
Entitlement отвечает за право конкретного клиента её использовать.

## 83. FEATURE ROLLOUT

Будущий staged rollout, например `AI_ANALYTICS_V2`: 0% → 10% → 50% → 100%.

## 84. ANALYTICS EVENTS

Нужны продуктовые события:

- registration_completed
- workspace_created
- crm_connect_started
- crm_connect_completed
- initial_sync_completed
- trial_started
- pricing_viewed
- checkout_started
- payment_completed
- subscription_canceled

## 85. FUNNEL

```text
Website visitor
↓
Registration
↓
Verified
↓
Workspace
↓
CRM connected
↓
Trial activated
↓
Dashboard viewed
↓
Pricing viewed
↓
Checkout
↓
Paid
↓
Retained
```

Каждый переход измерим.

## 86. API VERSIONING

Использовать `/api/v1/` с самого начала, особенно из-за независимого цикла обновления Desktop.

В текущем backend внутренняя Hono base path `/v1`; reverse proxy может добавлять внешний `/api` prefix без дублирования версии.

## 87. BACKWARD COMPATIBILITY

Backend не ломает старую Desktop версию внезапно.

Breaking changes требуют `/api/v2` либо периода совместимости.

## 88. DESKTOP VERSION CHECK

Desktop может читать:

```json
{
  "minimumDesktopVersion": "...",
  "latestDesktopVersion": "...",
  "maintenance": false
}
```

через `GET /app-config`.

## 89. MAINTENANCE MODE

Frontend должен уметь показать нормальный maintenance screen вместо каскада ошибок.

## 90. HEALTH SYSTEM

Внутренние endpoints:

- `/health/live`
- `/health/ready`

Отдельная диагностика database, redis, worker, payment provider, CRM provider.

## 91. БАЗОВАЯ СХЕМА БД

Ядро:

- users
- sessions
- devices
- email_verifications
- password_resets
- organizations
- organization_members
- organization_invites
- onboarding_progress
- plans
- plan_prices
- billing_customers
- subscriptions
- subscription_items
- payments
- payment_attempts
- invoices
- webhook_events
- entitlement_grants
- integration_slots
- integrations
- integration_credentials
- sync_jobs
- notifications
- notification_preferences
- audit_logs

Плюс существующие таблицы AERA: CRM entities, analytics, orders, customers, metrics и т.д.

## 92. НЕ ДЕЛАТЬ СЕЙЧАС

Подготовить архитектурно, но не реализовывать без необходимости:

- SSO
- SAML
- enterprise contracts
- resellers
- multi-currency billing
- complex permissions
- mobile native app
- public API
- referral program
- marketplace
- plugin marketplace

## 93. IMPLEMENTATION PHASE 1

Identity foundation:

- User
- Registration
- Email verification
- Login
- Sessions
- Password reset
- Security middleware

После Phase 1 пользователь может безопасно зарегистрироваться и авторизоваться.

## 94. IMPLEMENTATION PHASE 2

Workspace:

- Organization
- Membership
- Role system
- Workspace creation
- Bootstrap endpoint

## 95. IMPLEMENTATION PHASE 3

Onboarding:

- CRM selector
- connection
- mapping
- status setup
- initial sync
- progress state

## 96. IMPLEMENTATION PHASE 4

Trial:

- TrialGrant
- trial activation
- trial countdown
- trial expiry
- trial notifications

## 97. IMPLEMENTATION PHASE 5

Billing foundation:

- Plans
- Prices
- Subscription
- SubscriptionItems
- IntegrationSlots

Без реальных денег; сначала fake provider.

## 98. IMPLEMENTATION PHASE 6

Entitlements:

- resolver
- backend guards
- frontend guards
- access modes

## 99. IMPLEMENTATION PHASE 7

Payment Provider:

- checkout
- webhooks
- payments
- renewals
- failures
- cancellation
- refund state

Production payment processing подключается только после этого.

## 100. IMPLEMENTATION PHASE 8

Billing UI:

- pricing
- checkout result
- subscription settings
- payment history
- upgrade
- downgrade
- cancel
- resume

## 101. IMPLEMENTATION PHASE 9

Team:

- invites
- roles
- member management

## 102. IMPLEMENTATION PHASE 10

Admin:

- users
- organizations
- billing
- integrations
- sync
- audit
- support actions

## 103. IMPLEMENTATION PHASE 11

Notifications:

- email
- in-app
- billing alerts
- integration alerts
- security alerts

## 104. IMPLEMENTATION PHASE 12

Hardening:

- security audit
- tenant isolation tests
- payment failure tests
- webhook replay tests
- concurrency tests
- integration failure tests
- access control tests
- backup/restore test
- load test

## 105. КРИТИЧЕСКИЕ NEGATIVE RULES

Cursor/agents запрещено:

- хранить payment success во frontend state
- активировать subscription через success URL
- доверять цене с frontend
- хранить CRM credentials plaintext
- создавать отдельную auth систему Desktop
- привязывать CRM данные напрямую к user_id
- писать проверки тарифов по всему frontend
- использовать `if(plan === "...")` вместо Entitlements
- делать sync внутри HTTP request
- удалять данные при cancel subscription
- создавать микросервисы без реальной необходимости
- создавать новые архитектурные слои без причины
- дублировать billing logic
- дублировать authentication logic
- создавать отдельные таблицы для каждого CRM provider
- создавать новые файлы вместо расширения существующего корректного модуля без необходимости
- скрывать backend ошибки generic "Something went wrong" без request_id
- передавать внутренние stack traces пользователю
- мержить payment system без sandbox tests

## 106. ГЛАВНЫЙ ПРИНЦИП AERA

В любой момент система должна ответить на пять вопросов:

1. Кто это? → User
2. К какой компании он относится? → Organization + Membership
3. Что оплачено? → Billing
4. Что ему разрешено? → Entitlements
5. Какие данные ему принадлежат? → organization_id

Эти пять вещей независимы и централизованы.

## 107. ПОЛНЫЙ USER JOURNEY

```text
aera website
     │
     ▼
Регистрация
     │
     ▼
Email verification
     │
     ▼
Создание Workspace
     │
     ▼
Подключение CRM
     │
     ▼
Mapping + настройки
     │
     ▼
Initial Sync
     │
     ▼
7-day Trial
     │
     ▼
Dashboard
     │
     ▼
Pricing
     │
     ▼
Checkout
     │
     ▼
Payment Provider
     │
     ▼
Webhook
     │
     ▼
Subscription ACTIVE
     │
     ▼
Entitlements
     │
     ▼
Full AERA
     │
     ├───────────────┐
     │               │
     ▼               ▼
Renewal          Cancellation
     │               │
     ▼               ▼
ACTIVE       ACTIVE until period end
     │               │
     │               ▼
     │            EXPIRED
     │               │
     ▼               ▼
Payment fail     READ ONLY
     │               │
     ▼               ▼
PAST_DUE       Reactivate
     │               │
     ▼               │
GRACE_PERIOD         │
     │               │
     ├──── payment ──┘
     │
     ▼
EXPIRED
```

Это единый source of truth для дальнейшей реализации регистрации, авторизации, onboarding, CRM, trial, billing и подписок AERA.
