import { L } from './compile'
import type { Integrator, IntegratorPreset, Preset, WebhookPreset } from './types'

/**
 * Systems without a usable token-based API: their data reaches AERA's generic webhook through
 * an official integration platform that lists the system. The mapping says which field of the
 * platform's trigger record goes into which AERA Generic Event field.
 */

const app = (id: Integrator, slug: string) => ({
  id,
  url:
    id === 'albato'
      ? `https://albato.ru/app-${slug}`
      : id === 'zapier'
        ? `https://zapier.com/apps/${slug}/integrations`
        : id === 'make'
          ? `https://www.make.com/en/integrations/${slug}`
          : `https://apix-drive.com/ru/${slug}`,
})

const OAUTH_ONLY = (name: string) =>
  L(
    `API ${name} доступен только через OAuth-приложение с входом пользователя; постоянного ключа только для чтения нет. Платформа интеграций уже прошла проверку ${name} и хранит вход у себя.`,
    `The ${name} API is available only through an OAuth app with user sign-in; there is no long-lived read-only key. The integration platform is already approved by ${name} and keeps the sign-in.`,
  )

const megaplan: IntegratorPreset = {
  id: 'megaplan',
  name: 'Мегаплан',
  category: 'crm',
  region: 'ru',
  method: 'integrator',
  docsUrl: 'https://dev.megaplan.ru/api/API_deals.html',
  integrators: [app('albato', 'megaplan')],
  reason: L(
    'API Мегаплана требует входа по логину и паролю (v3) или подписи каждого запроса секретом пользователя (v1); ключа только для чтения нет.',
    'The Megaplan API needs a user login and password (v3) or a per-request signature with the user secret (v1); there is no read-only key.',
  ),
  reads: L('Сделки: сумма, статус, контрагент.', 'Deals: amount, status, counterparty.'),
  fields: [],
  events: [
    {
      entityType: 'opportunity',
      trigger: L('Новая или изменённая сделка', 'New or updated deal'),
      externalId: 'Id',
      eventId: ['Id', 'TimeUpdated'],
      occurredAt: 'TimeUpdated',
      fields: { amount: 'FinalPrice', status: 'Status', customer_id: 'Contractor.Id' },
      constants: { currency: 'RUB' },
    },
  ],
}

const tilda: IntegratorPreset = {
  id: 'tilda',
  name: 'Tilda',
  category: 'marketing',
  region: 'ru',
  method: 'integrator',
  docsUrl: 'https://help-ru.tilda.cc/forms/webhook',
  integrators: [app('albato', 'tilda'), app('zapier', 'tilda-publishing')],
  reason: L(
    'Тильда отправляет заявки только вебхуком в своём формате, без подписи, и не даёт API для чтения заявок.',
    'Tilda only pushes form submissions as unsigned webhooks in its own format and has no API to read them.',
  ),
  reads: L(
    'Заявки с форм как обращения и заказы из корзины (сумма заказа).',
    'Form submissions as leads and cart orders (order total).',
  ),
  notes: L(
    'Добавьте в форму скрытое поле aera_lead_id (его заполняет трекинг AERA) — тогда заявки однозначно связываются с рекламным источником.',
    'Add a hidden aera_lead_id field to the form (filled by the AERA tracking snippet) to attribute submissions deterministically.',
  ),
  fields: [],
  events: [
    {
      entityType: 'lead',
      trigger: L('Новая заявка с формы', 'New form submission'),
      externalId: 'tranid',
      eventId: ['tranid'],
      occurredAt: 'received_at',
      fields: { aera_lead_id: 'aera_lead_id' },
      constants: { status: 'new' },
    },
    {
      entityType: 'order',
      trigger: L('Новая заявка с корзиной (оплата)', 'New submission with a cart (payment)'),
      externalId: 'payment.orderid',
      eventId: ['payment.orderid'],
      occurredAt: 'received_at',
      fields: { amount: 'payment.amount', aera_lead_id: 'aera_lead_id' },
      constants: { currency: 'RUB', status: 'new' },
    },
  ],
  statusMaps: { lead: { new: 'created' }, order: { new: 'created' } },
}

const salesforce: IntegratorPreset = {
  id: 'salesforce',
  name: 'Salesforce',
  category: 'crm',
  region: 'global',
  method: 'integrator',
  docsUrl:
    'https://developer.salesforce.com/docs/atlas.en-us.object_reference.meta/object_reference/sforce_api_objects_opportunity.htm',
  integrators: [
    app('zapier', 'salesforce'),
    app('make', 'salesforce'),
    app('albato', 'salesforce'),
  ],
  reason: OAUTH_ONLY('Salesforce'),
  reads: L(
    'Возможности: сумма, валюта, стадия, аккаунт.',
    'Opportunities: amount, currency, stage, account.',
  ),
  notes: L(
    'В организациях без мультивалютности поля CurrencyIsoCode нет — укажите валюту константой.',
    'Orgs without multi-currency have no CurrencyIsoCode field — put the currency as a constant.',
  ),
  fields: [],
  events: [
    {
      entityType: 'opportunity',
      trigger: L('Новая или обновлённая возможность (Opportunity)', 'New or updated Opportunity'),
      externalId: 'Id',
      eventId: ['Id', 'LastModifiedDate'],
      occurredAt: 'LastModifiedDate',
      fields: {
        amount: 'Amount',
        currency: 'CurrencyIsoCode',
        status: 'StageName',
        customer_id: 'AccountId',
      },
    },
  ],
  statusMaps: { opportunity: { 'Closed Won': 'completed', 'Closed Lost': 'lost' } },
}

const zoho: IntegratorPreset = {
  id: 'zoho_crm',
  name: 'Zoho CRM',
  category: 'crm',
  region: 'global',
  method: 'integrator',
  docsUrl: 'https://www.zoho.com/crm/developer/docs/api/v8/get-records.html',
  integrators: [app('zapier', 'zoho-crm'), app('make', 'zoho-crm'), app('albato', 'zoho')],
  reason: OAUTH_ONLY('Zoho CRM'),
  reads: L('Сделки: сумма, валюта, стадия, аккаунт.', 'Deals: amount, currency, stage, account.'),
  fields: [],
  events: [
    {
      entityType: 'opportunity',
      trigger: L('Новая или изменённая сделка (Deal)', 'New or updated Deal'),
      externalId: 'id',
      eventId: ['id', 'Modified_Time'],
      occurredAt: 'Modified_Time',
      fields: {
        amount: 'Amount',
        currency: 'Currency',
        status: 'Stage',
        customer_id: 'Account_Name.id',
      },
    },
  ],
  statusMaps: { opportunity: { 'Closed Won': 'completed', 'Closed Lost': 'lost' } },
}

const dynamics: IntegratorPreset = {
  id: 'dynamics365',
  name: 'Microsoft Dynamics 365',
  category: 'crm',
  region: 'global',
  method: 'integrator',
  docsUrl:
    'https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/opportunity',
  integrators: [
    app('zapier', 'microsoft-dynamics-crm'),
    app('make', 'microsoft-dynamics-crm'),
    app('albato', 'microsoft_dynamics_crm_365'),
  ],
  reason: OAUTH_ONLY('Microsoft Dynamics 365 (Dataverse)'),
  reads: L(
    'Возможности: оценочная сумма, состояние, клиент.',
    'Opportunities: estimated value, state, customer.',
  ),
  notes: L(
    'Валюта хранится ссылкой на запись валюты — укажите код валюты константой в шаблоне.',
    'The currency is a lookup to a currency record — set the currency code as a constant in the template.',
  ),
  fields: [],
  events: [
    {
      entityType: 'opportunity',
      trigger: L('Новая или изменённая возможность (opportunity)', 'New or updated opportunity'),
      externalId: 'opportunityid',
      eventId: ['opportunityid', 'modifiedon'],
      occurredAt: 'modifiedon',
      fields: { amount: 'estimatedvalue', status: 'statecode', customer_id: '_customerid_value' },
      constants: { currency: 'USD' },
    },
  ],
  statusMaps: { opportunity: { '0': 'qualified', '1': 'completed', '2': 'lost' } },
}

const quickbooks: IntegratorPreset = {
  id: 'quickbooks',
  name: 'QuickBooks Online',
  category: 'accounting',
  region: 'global',
  method: 'integrator',
  docsUrl:
    'https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/payment',
  integrators: [
    app('zapier', 'quickbooks'),
    app('make', 'quickbooks'),
    app('albato', 'quickbooks'),
  ],
  reason: OAUTH_ONLY('QuickBooks Online'),
  reads: L(
    'Счета как заказы (сумма) и полученные платежи как подтверждённые.',
    'Invoices as orders (total) and received payments as confirmed payments.',
  ),
  fields: [],
  events: [
    {
      entityType: 'order',
      trigger: L('Новый или изменённый счёт (Invoice)', 'New or updated Invoice'),
      externalId: 'Id',
      eventId: ['Id', 'MetaData.LastUpdatedTime'],
      occurredAt: 'MetaData.LastUpdatedTime',
      fields: {
        amount: 'TotalAmt',
        currency: 'CurrencyRef.value',
        customer_id: 'CustomerRef.value',
      },
      constants: { status: 'invoiced' },
    },
    {
      entityType: 'payment',
      trigger: L('Новый платёж (Payment)', 'New Payment'),
      externalId: 'Id',
      eventId: ['Id', 'MetaData.LastUpdatedTime'],
      occurredAt: 'MetaData.LastUpdatedTime',
      fields: {
        amount: 'TotalAmt',
        currency: 'CurrencyRef.value',
        customer_id: 'CustomerRef.value',
      },
      constants: { confirmed: true, direction: 'incoming' },
    },
  ],
  statusMaps: { order: { invoiced: 'committed' } },
}

const xero: IntegratorPreset = {
  id: 'xero',
  name: 'Xero',
  category: 'accounting',
  region: 'global',
  method: 'integrator',
  docsUrl: 'https://developer.xero.com/documentation/api/accounting/payments',
  integrators: [app('zapier', 'xero'), app('make', 'xero'), app('albato', 'xero')],
  reason: OAUTH_ONLY('Xero'),
  reads: L(
    'Счета продаж как заказы (сумма, статус) и платежи как подтверждённые.',
    'Sales invoices as orders (total, status) and payments as confirmed payments.',
  ),
  fields: [],
  events: [
    {
      entityType: 'order',
      trigger: L(
        'Новый или изменённый счёт продажи (ACCREC)',
        'New or updated sales invoice (ACCREC)',
      ),
      externalId: 'InvoiceID',
      eventId: ['InvoiceID', 'UpdatedDateUTC'],
      occurredAt: 'UpdatedDateUTC',
      fields: {
        amount: 'Total',
        currency: 'CurrencyCode',
        status: 'Status',
        customer_id: 'Contact.ContactID',
      },
    },
    {
      entityType: 'payment',
      trigger: L('Новый платёж', 'New payment'),
      externalId: 'PaymentID',
      eventId: ['PaymentID', 'UpdatedDateUTC'],
      occurredAt: 'UpdatedDateUTC',
      fields: {
        amount: 'Amount',
        currency: 'Invoice.CurrencyCode',
        outcome_id: 'Invoice.InvoiceID',
      },
      constants: { confirmed: true, outcome_type: 'order' },
    },
  ],
  statusMaps: {
    order: { DRAFT: 'created', AUTHORISED: 'committed', PAID: 'completed', VOIDED: 'cancelled' },
  },
}

const paypal: IntegratorPreset = {
  id: 'paypal',
  name: 'PayPal',
  category: 'payments',
  region: 'global',
  method: 'integrator',
  docsUrl: 'https://developer.paypal.com/docs/api/payments/v2/#captures_get',
  integrators: [app('zapier', 'paypal'), app('make', 'paypal'), app('albato', 'paypal')],
  reason: L(
    'API PayPal работает только через OAuth-приложение разработчика, а история транзакций отдаётся окнами не длиннее 31 дня.',
    'The PayPal API works only through a developer OAuth app, and transaction history is served in windows of at most 31 days.',
  ),
  reads: L('Завершённые платежи и возвраты.', 'Completed captures and refunds.'),
  fields: [],
  events: [
    {
      entityType: 'payment',
      trigger: L(
        'Платёж завершён (PAYMENT.CAPTURE.COMPLETED)',
        'Payment captured (PAYMENT.CAPTURE.COMPLETED)',
      ),
      externalId: 'resource.id',
      eventId: ['id'],
      occurredAt: 'resource.update_time',
      fields: { amount: 'resource.amount.value', currency: 'resource.amount.currency_code' },
      constants: { confirmed: true, direction: 'incoming' },
    },
    {
      entityType: 'payment',
      trigger: L(
        'Платёж возвращён (PAYMENT.CAPTURE.REFUNDED)',
        'Payment refunded (PAYMENT.CAPTURE.REFUNDED)',
      ),
      externalId: 'resource.id',
      eventId: ['id'],
      occurredAt: 'resource.update_time',
      fields: { amount: 'resource.amount.value', currency: 'resource.amount.currency_code' },
      constants: { confirmed: true, direction: 'refund' },
    },
  ],
}

/**
 * Any system that can send its own JSON to a URL (forms, quizzes, telephony and chat services
 * with an outgoing-webhook setting): it posts AERA Generic Events straight to the AERA webhook.
 * The paths below are the customer's own field names, shown as `{{…}}` in the body template.
 */
const anyWebhook: WebhookPreset = {
  id: 'any-webhook',
  name: 'Любая система с вебхуком',
  category: 'other',
  region: 'ru',
  method: 'webhook',
  docsUrl: 'https://github.com/M1ST7K/aera/blob/main/docs/connectors/generic-webhook.md',
  reason: L(
    'Для систем без готового пресета, которые умеют отправлять HTTP-запрос с собственным JSON (квизы, формы, телефония, чаты). Если система умеет только свой формат — подключите её через Albato, Make или Zapier и отправляйте этот же шаблон.',
    'For systems without a ready preset that can send an HTTP request with custom JSON (quizzes, forms, telephony, chats). If the system only sends its own format, route it through Albato, Make or Zapier and send this same template.',
  ),
  reads: L(
    'Заявки, сделки или заказы и оплаты — в формате AERA Generic Event.',
    'Leads, deals or orders and payments — in AERA Generic Event form.',
  ),
  notes: L(
    'Передавайте в заявке aera_lead_id (его заполняет трекинг AERA на сайте) — тогда источник рекламы определяется однозначно.',
    'Pass aera_lead_id with each lead (filled by the AERA site tracking) so the ad source is attributed deterministically.',
  ),
  fields: [],
  events: [
    {
      entityType: 'lead',
      trigger: L('Новая заявка или обращение', 'New lead or enquiry'),
      externalId: 'id',
      eventId: ['id', 'updated_at'],
      occurredAt: 'updated_at',
      fields: { status: 'status', aera_lead_id: 'aera_lead_id' },
    },
    {
      entityType: 'order',
      trigger: L('Новый или изменённый заказ', 'New or updated order'),
      externalId: 'id',
      eventId: ['id', 'updated_at'],
      occurredAt: 'updated_at',
      fields: {
        amount: 'total',
        currency: 'currency',
        status: 'status',
        customer_id: 'customer_id',
        aera_lead_id: 'aera_lead_id',
      },
    },
    {
      entityType: 'payment',
      trigger: L('Поступившая оплата', 'Received payment'),
      externalId: 'id',
      eventId: ['id'],
      occurredAt: 'paid_at',
      fields: { amount: 'amount', currency: 'currency', outcome_id: 'order_id' },
      constants: { outcome_type: 'order', confirmed: true, direction: 'incoming' },
    },
  ],
}

export const RU_INTEGRATOR_PRESETS: Preset[] = [megaplan, tilda, anyWebhook]
export const GLOBAL_INTEGRATOR_PRESETS: Preset[] = [
  salesforce,
  zoho,
  dynamics,
  quickbooks,
  xero,
  paypal,
]
