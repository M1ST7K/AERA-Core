import { GENERIC_WEBHOOK_KEY, type GenericEntityType } from '@aera/connector-generic-webhook'
import { L, secret } from './compile'
import type {
  ApiPreset,
  IntegratorPreset,
  NativePreset,
  Preset,
  PresetCategory,
  PresetRegion,
  WebhookEventMapping,
} from './types'

const albato = (url: string) => [{ id: 'albato' as const, url }]

function viaAlbato(input: {
  id: string
  name: string
  category: PresetCategory
  region?: PresetRegion
  docsUrl: string
  albatoUrl: string
  readsRu: string
  readsEn: string
  reasonRu: string
  reasonEn: string
  notesRu?: string
  notesEn?: string
  events: WebhookEventMapping[]
}): IntegratorPreset {
  return {
    id: input.id,
    name: input.name,
    category: input.category,
    region: input.region ?? 'ru',
    method: 'integrator',
    docsUrl: input.docsUrl,
    integrators: albato(input.albatoUrl),
    reason: L(input.reasonRu, input.reasonEn),
    reads: L(input.readsRu, input.readsEn),
    ...(input.notesRu && input.notesEn ? { notes: L(input.notesRu, input.notesEn) } : {}),
    fields: [],
    events: input.events,
  }
}

function performanceEvent(
  labelRu: string,
  labelEn: string,
  sourceKind: 'trigger' | 'action' = 'trigger',
): WebhookEventMapping {
  return {
    entityType: 'marketing_performance',
    sourceKind,
    trigger: L(labelRu, labelEn),
    externalId: 'campaign_id',
    eventId: ['campaign_id', 'period_start', 'period_end'],
    occurredAt: 'period_end',
    fields: {
      period_start: 'period_start',
      period_end: 'period_end',
      campaign_id: 'campaign_id',
      campaign_name: 'campaign_name',
      ad_group_id: 'ad_group_id',
      ad_id: 'ad_id',
      impressions: 'impressions',
      clicks: 'clicks',
      spend: 'spend',
      currency: 'currency',
      conversions: 'conversions',
      conversion_value: 'conversion_value',
    },
  }
}

function marketingEvent(
  triggerRu: string,
  triggerEn: string,
  eventType: string,
): WebhookEventMapping {
  return {
    entityType: 'marketing_performance',
    sourceKind: 'trigger',
    trigger: L(triggerRu, triggerEn),
    externalId: 'event_id',
    eventId: ['event_id'],
    occurredAt: 'occurred_at',
    fields: {
      campaign_id: 'campaign_id',
      campaign_name: 'campaign_name',
    },
    constants: { event_type: eventType },
  }
}

function leadEvent(
  triggerRu: string,
  triggerEn: string,
  externalId = 'id',
  occurredAt = 'created_at',
): WebhookEventMapping {
  return {
    entityType: 'lead',
    sourceKind: 'trigger',
    trigger: L(triggerRu, triggerEn),
    externalId,
    eventId: [externalId, occurredAt],
    occurredAt,
    fields: { status: 'status' },
  }
}

const yandexDirect = viaAlbato({
  id: 'yandex_direct',
  name: 'Яндекс Директ',
  category: 'advertising',
  docsUrl: 'https://yandex.ru/dev/direct/doc/ru/',
  albatoUrl: 'https://albato.ru/app-yandexdirect',
  readsRu: 'Статистика рекламных кампаний: расходы, показы, клики и конверсии.',
  readsEn: 'Advertising campaign performance: spend, impressions, clicks and conversions.',
  reasonRu:
    'Прямой API требует OAuth-приложение и одобренный доступ к API Директа. До одобрения приложения AERA подключение идёт через Albato.',
  reasonEn:
    'The direct API requires an OAuth application and approved Direct API access. Until the AERA app is approved, connect through Albato.',
  events: [
    performanceEvent(
      'Выгрузка статистики по кампаниям и объявлениям',
      'Campaign and ad statistics',
    ),
  ],
})

const vkAds = viaAlbato({
  id: 'vk_ads',
  name: 'VK Реклама',
  category: 'advertising',
  docsUrl: 'https://ads.vk.com/help/articles/api',
  albatoUrl:
    'https://help.albato.ru/ru/article/rukovodstvo-po-rabote-s-vk-reklama-v-albato-1xsq4u5/',
  readsRu: 'Расходы и статистика рекламных кампаний, а также лиды из лид-форм.',
  readsEn: 'Campaign spend and performance plus lead-form leads.',
  reasonRu:
    'Для прямого подключения нужен собственный авторизованный клиент VK Рекламы. Albato уже поддерживает выдачу доступа и статистику аккаунта.',
  reasonEn:
    'A direct connection needs an authorized VK Ads client. Albato already supports account consent and account statistics.',
  events: [performanceEvent('Расходы на рекламу по кампаниям', 'Advertising spend by campaign')],
})

const googleAds = viaAlbato({
  id: 'google_ads',
  name: 'Google Ads',
  category: 'advertising',
  region: 'global',
  docsUrl: 'https://developers.google.com/google-ads/api/docs/start',
  albatoUrl: 'https://albato.ru/app-googleadwords',
  readsRu: 'Расходы, показы, клики и конверсии рекламных кампаний.',
  readsEn: 'Campaign spend, impressions, clicks and conversions.',
  reasonRu:
    'Прямой Google Ads API требует OAuth-приложение и собственную настройку доступа проекта AERA. До готовности прямого клиента используется пользовательская авторизация Albato.',
  reasonEn:
    'Direct Google Ads API access requires an OAuth application and AERA project access setup. Albato user authorization is used until the direct client is ready.',
  events: [performanceEvent('Рекламные расходы', 'Advertising spend')],
})

const metaAds = viaAlbato({
  id: 'meta_ads',
  name: 'Meta Ads (Facebook / Instagram)',
  category: 'advertising',
  region: 'global',
  docsUrl: 'https://developers.facebook.com/docs/marketing-apis/',
  albatoUrl: 'https://albato.ru/app-facebook',
  readsRu: 'Расходы и статистика рекламы Facebook/Instagram и данные лид-форм.',
  readsEn: 'Facebook/Instagram ad spend and performance plus lead-form data.',
  reasonRu:
    'Marketing API требует Meta App, OAuth и рекламные разрешения. Albato уже реализует авторизацию и выгрузку расходов/статистики.',
  reasonEn:
    'Marketing API requires a Meta App, OAuth and advertising permissions. Albato already handles authorization and spend/statistics export.',
  events: [performanceEvent('Расходы на рекламу', 'Advertising spend')],
})

const tiktokAds = viaAlbato({
  id: 'tiktok_ads',
  name: 'TikTok Ads',
  category: 'advertising',
  region: 'global',
  docsUrl: 'https://business-api.tiktok.com/portal/docs',
  albatoUrl: 'https://albato.ru/app-tiktok',
  readsRu: 'Расходы на рекламу TikTok Business и новые лиды из Lead Generation.',
  readsEn: 'TikTok Business advertising spend and new Lead Generation leads.',
  reasonRu:
    'Прямой Marketing API требует зарегистрированное приложение и OAuth. Albato сейчас предоставляет триггеры расходов и новых лидов.',
  reasonEn:
    'The direct Marketing API requires a registered app and OAuth. Albato currently exposes advertising-spend and new-lead triggers.',
  events: [
    performanceEvent('Расходы на рекламу (Бета)', 'Advertising spend (Beta)'),
    leadEvent('Лид создан', 'Lead created', 'lead_id', 'created_at'),
  ],
})

const avitoAds = viaAlbato({
  id: 'avito_ads',
  name: 'Авито',
  category: 'marketing',
  docsUrl: 'https://developers.avito.ru/api-catalog',
  albatoUrl: 'https://albato.ru/app-avito',
  readsRu: 'Статистика объявлений Авито.',
  readsEn: 'Avito listing statistics.',
  reasonRu:
    'Пользовательский доступ Avito API работает через OAuth. До отдельного Avito OAuth-клиента AERA используем готовую авторизацию Albato.',
  reasonEn:
    'User Avito API access is OAuth-based. Albato authorization is used until AERA has a dedicated Avito OAuth client.',
  events: [performanceEvent('Получить статистику объявления', 'Get listing statistics', 'action')],
})

const ga4 = viaAlbato({
  id: 'google_analytics_4',
  name: 'Google Analytics 4',
  category: 'analytics',
  region: 'global',
  docsUrl: 'https://developers.google.com/analytics/devguides/reporting/data/v1',
  albatoUrl: 'https://albato.ru/app-googleanalytics',
  readsRu: 'Отчёты GA4 по кампаниям, трафику и конверсиям.',
  readsEn: 'GA4 reports for campaigns, traffic and conversions.',
  reasonRu:
    'Data API требует Google OAuth и отдельный клиент AERA. Albato уже предоставляет пользовательский OAuth и действие Run report.',
  reasonEn:
    'The Data API requires Google OAuth and an AERA client. Albato already provides user OAuth and a Run report action.',
  events: [performanceEvent('Запустить отчёт', 'Run report', 'action')],
})

const mangoOffice = viaAlbato({
  id: 'mango_office',
  name: 'Mango Office',
  category: 'support',
  docsUrl: 'https://www.mango-office.ru/support/integratsiya/api/',
  albatoUrl: 'https://albato.ru/app-mangooffice',
  readsRu: 'События входящих и исходящих звонков.',
  readsEn: 'Inbound and outbound call events.',
  reasonRu:
    'Прямое API-подключение требует несколько реквизитов API/подписи, то есть это не сценарий «один ключ». Albato поддерживает события телефонии.',
  reasonEn:
    'Direct API access requires multiple API/signing credentials, so it is not a one-key flow. Albato supports telephony events.',
  events: [leadEvent('Завершение звонка', 'Call finished', 'call_id', 'ended_at')],
})

const sipuni = viaAlbato({
  id: 'sipuni',
  name: 'Sipuni',
  category: 'support',
  docsUrl: 'https://sipuni.com/api',
  albatoUrl: 'https://albato.ru/app-sipuni',
  readsRu: 'Начало, ответ и завершение звонков.',
  readsEn: 'Call start, answer and completion events.',
  reasonRu:
    'Статистика Sipuni подписывается хэшем и требует дополнительных реквизитов. Albato уже даёт готовые триггеры звонков.',
  reasonEn:
    'Sipuni statistics use signed requests and additional credentials. Albato already exposes ready call triggers.',
  events: [leadEvent('Завершение звонка', 'Call finished', 'call_id', 'ended_at')],
})

const zadarma = viaAlbato({
  id: 'zadarma',
  name: 'Zadarma / Новофон',
  category: 'support',
  docsUrl: 'https://zadarma.com/ru/support/api/',
  albatoUrl: 'https://albato.ru/app-zadarma',
  readsRu: 'События звонков и данные виртуальной АТС.',
  readsEn: 'Call events and virtual PBX data.',
  reasonRu:
    'API требует пару key + secret и подпись запросов, поэтому это не «один ключ». Через Albato подключение уже поддерживается.',
  reasonEn:
    'The API requires a key + secret pair and signed requests, so it is not a one-key flow. Albato already supports the connection.',
  events: [leadEvent('Завершение входящего звонка', 'Incoming call ended', 'call_id', 'ended_at')],
})

const telphin = viaAlbato({
  id: 'telphin',
  name: 'Телфин',
  category: 'support',
  docsUrl: 'https://apiproxy.telphin.ru/api/ver1.0/doc/',
  albatoUrl: 'https://albato.ru/app-telphin',
  readsRu: 'Входящие, исходящие и пропущенные вызовы, завершение соединения.',
  readsEn: 'Inbound, outbound and missed calls plus call completion.',
  reasonRu:
    'Полноценное стороннее подключение строится через OAuth/приложение интегратора. Albato уже предоставляет события вызовов.',
  reasonEn:
    'A proper third-party connection uses OAuth/an integrator application. Albato already exposes call events.',
  events: [leadEvent('Окончание соединения', 'Call ended', 'call_id', 'ended_at')],
})

const jivo = viaAlbato({
  id: 'jivo',
  name: 'Jivo',
  category: 'support',
  docsUrl: 'https://www.jivo.ru/help/api/',
  albatoUrl: 'https://help.albato.ru/ru/article/podklyuchenie-jivosite-k-albato-1abde49/',
  readsRu: 'Новые диалоги и обращения из чата.',
  readsEn: 'New chat conversations and enquiries.',
  reasonRu:
    'Jivo передаёт события собственным webhook-форматом. Albato принимает их и позволяет преобразовать в единый webhook AERA.',
  reasonEn:
    'Jivo emits its own webhook payload. Albato receives it and can transform it into the AERA Generic Event format.',
  events: [leadEvent('Новый диалог / обращение', 'New conversation / enquiry', 'chat_id')],
})

const wazzup = viaAlbato({
  id: 'wazzup',
  name: 'Wazzup',
  category: 'support',
  docsUrl: 'https://wazzup24.com/help/api-en/',
  albatoUrl: 'https://albato.ru/app-wazzup',
  readsRu: 'Новые диалоги и сообщения WhatsApp/Telegram через Wazzup.',
  readsEn: 'New WhatsApp/Telegram conversations and messages through Wazzup.',
  reasonRu:
    'REST API имеет токен, но получение новых сообщений строится вокруг webhook/subscription-механики. Albato уже даёт готовый поток событий.',
  reasonEn:
    'The REST API has a token, but new-message delivery relies on webhook/subscription mechanics. Albato already exposes the event stream.',
  events: [leadEvent('Новое сообщение', 'New message', 'message_id')],
})

const umnico: ApiPreset = {
  id: 'umnico',
  name: 'Umnico',
  category: 'support',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://api.umnico.com/docs/ru/',
  reads: L(
    'Все обращения Umnico: идентификатор, статус, клиент и время последнего сообщения.',
    'All Umnico enquiries: id, status, customer and last-message timestamp.',
  ),
  notes: L(
    'Подключается напрямую одним API-токеном из Настройки → Открытое API. Перед активацией AERA выполняет живой probe API; тексты сообщений не сохраняются.',
    'Connects directly with one API token from Settings → Open API. AERA runs a live API probe before activation; message text is not stored.',
  ),
  keyUrl: 'https://web.umnico.com/',
  keySteps: L('Настройки → Открытое API → скопировать токен.', 'Settings → Open API → copy token.'),
  fields: [
    secret(
      'apiKey',
      'apiKey',
      L('API token', 'API token'),
      L('Umnico → Настройки → Открытое API → token.', 'Umnico → Settings → Open API → token.'),
    ),
  ],
  build: () => ({
    baseUrl: 'https://api.umnico.com',
    auth: {
      kind: 'header_template',
      headerName: 'Authorization',
      template: 'Bearer {{secret:apiKey}}',
    },
    resources: [
      {
        key: 'leads',
        entityType: 'lead',
        path: '/v1.3/leads/all',
        query: {},
        responseRoot: '',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit', firstOffset: 0 },
        pageSize: 200,
        timeoutMs: 15_000,
        idPath: 'id',
        createdAtPath: 'createdAt',
        updatedAtPath: 'message.timestamp',
        updatedSinceParam: 'from',
        dateFormat: 'unix_ms',
      },
    ],
    fieldMaps: { leads: { status: { path: 'statusId' } } },
  }),
}

const chat2desk = viaAlbato({
  id: 'chat2desk',
  name: 'Chat2Desk',
  category: 'support',
  docsUrl: 'https://api.chat2desk.com/docs',
  albatoUrl: 'https://albato.ru/app-chat2desk',
  readsRu: 'Новые клиенты, диалоги и сообщения.',
  readsEn: 'New customers, conversations and messages.',
  reasonRu:
    'У Chat2Desk есть API token, но для потока новых сообщений нужен событийный слой. Albato уже предоставляет соответствующие триггеры.',
  reasonEn:
    'Chat2Desk has an API token, but new-message ingestion needs an event layer. Albato already provides the required triggers.',
  events: [
    leadEvent(
      'Написал новый клиент / пришло сообщение',
      'New customer / new message',
      'message_id',
    ),
  ],
})

const talkMe = viaAlbato({
  id: 'talk_me',
  name: 'Talk-Me',
  category: 'support',
  docsUrl: 'https://talk-me.ru/',
  albatoUrl: 'https://albato.ru/app-talkme',
  readsRu: 'Новые диалоги и сообщения онлайн-чата.',
  readsEn: 'New live-chat conversations and messages.',
  reasonRu:
    'API использует X-Token, но полезная для аналитики доставка диалогов событийная. Albato уже поддерживает триггеры Talk-Me.',
  reasonEn:
    'The API uses X-Token, but analytics-grade conversation delivery is event-driven. Albato already supports Talk-Me triggers.',
  events: [
    leadEvent(
      'Начат диалог / получено сообщение',
      'Conversation started / message received',
      'dialog_id',
    ),
  ],
})

const unisender = viaAlbato({
  id: 'unisender',
  name: 'UniSender',
  category: 'marketing',
  docsUrl: 'https://www.unisender.com/ru/support/api/',
  albatoUrl: 'https://albato.ru/app-unisender',
  readsRu: 'Подписки, отписки и прочтения email-рассылок.',
  readsEn: 'Email subscriptions, unsubscribes and reads.',
  reasonRu:
    'API-ключ доступен, но событийный поток рассылок удобнее получать готовыми триггерами Albato без хранения ключа AERA.',
  reasonEn:
    'An API key is available, but the campaign event stream is more practical through Albato triggers without AERA storing that key.',
  events: [
    marketingEvent(
      'Изменение статуса подписки получателя (подписался на список впервые)',
      'Recipient subscribed for the first time',
      'subscribed',
    ),
    marketingEvent(
      'Изменение статуса подписки получателя (отписался от списка)',
      'Recipient unsubscribed',
      'unsubscribed',
    ),
    marketingEvent(
      'Сообщение доставлено и зарегистрировано его прочтение.',
      'Message delivered and read',
      'email_open',
    ),
  ],
})

const sendpulse = viaAlbato({
  id: 'sendpulse',
  name: 'SendPulse',
  category: 'marketing',
  region: 'global',
  docsUrl: 'https://sendpulse.com/integrations/api',
  albatoUrl: 'https://albato.ru/app-sendpulse',
  readsRu: 'События email-кампаний: открытия, переходы и отписки.',
  readsEn: 'Email campaign events: opens, clicks and unsubscribes.',
  reasonRu:
    'Для событий рассылок нужен набор API/webhook-механизмов. Albato уже поддерживает открытия, переходы и отписки.',
  reasonEn:
    'Campaign events require API/webhook mechanisms. Albato already supports opens, clicks and unsubscribes.',
  events: [
    marketingEvent('Открытие рассылки', 'Campaign opened', 'email_open'),
    marketingEvent('Переход по ссылке', 'Link clicked', 'email_click'),
    marketingEvent('Пользователь отписался', 'User unsubscribed', 'unsubscribed'),
  ],
})

const dashamail = viaAlbato({
  id: 'dashamail',
  name: 'DashaMail',
  category: 'marketing',
  docsUrl: 'https://dashamail.ru/api/',
  albatoUrl: 'https://albato.ru/app-dashamail',
  readsRu: 'События рассылок: открытия, клики и отписки.',
  readsEn: 'Campaign events: opens, clicks and unsubscribes.',
  reasonRu:
    'API-ключ доступен, но событийная статистика надёжно приходит через готовые триггеры Albato.',
  reasonEn:
    'An API key is available, but event statistics are reliably delivered through Albato triggers.',
  events: [
    marketingEvent('Открытие письма', 'Email opened', 'email_open'),
    marketingEvent('Клик в письме', 'Email link clicked', 'email_click'),
    marketingEvent('Отписка', 'Unsubscribed', 'unsubscribed'),
  ],
})

const altegio = viaAlbato({
  id: 'altegio',
  name: 'Altegio',
  category: 'booking',
  docsUrl: 'https://developers.alteg.io/',
  albatoUrl: 'https://albato.ru/app-altegio',
  readsRu: 'Новые и изменённые записи клиентов, статус и стоимость услуг.',
  readsEn: 'New and changed customer appointments, status and service value.',
  reasonRu:
    'Публичная интеграция Altegio рассчитана на партнёрское приложение/токены. Albato уже предоставляет триггер «Получена запись».',
  reasonEn:
    'Public Altegio integration is designed around partner applications/tokens. Albato already provides the appointment trigger.',
  events: [
    {
      entityType: 'booking',
      sourceKind: 'trigger',
      trigger: L('Получена запись', 'Appointment received'),
      externalId: 'id',
      eventId: ['id', 'datetime'],
      occurredAt: 'datetime',
      fields: { amount: 'cost', currency: 'currency', status: 'status', customer_id: 'client.id' },
    },
  ],
})

const marquiz = viaAlbato({
  id: 'marquiz',
  name: 'Marquiz',
  category: 'marketing',
  docsUrl: 'https://help.marquiz.ru/',
  albatoUrl: 'https://albato.ru/app-marquiz',
  readsRu: 'Новые заявки из квизов как лиды AERA.',
  readsEn: 'New quiz submissions as AERA leads.',
  reasonRu:
    'Marquiz умеет передавать заявки через интеграции/webhook; Albato официально поддерживает триггер «Новая заявка».',
  reasonEn:
    'Marquiz can deliver submissions through integrations/webhooks; Albato supports the New submission trigger.',
  events: [leadEvent('Новая заявка', 'New submission', 'lead_id')],
})

const genericWebhookEntityTypes: GenericEntityType[] = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
  'marketing_performance',
]

const genericWebhook: NativePreset = {
  id: 'generic_webhook',
  name: 'Любая система с вебхуком',
  category: 'other',
  region: 'global',
  method: 'native',
  connectorKey: GENERIC_WEBHOOK_KEY,
  entityTypes: genericWebhookEntityTypes,
  docsUrl: 'https://github.com/M1ST7K/AERA/blob/main/docs/connectors/generic-webhook.md',
  reads: L(
    'Лиды, сделки, записи, заказы, оплаты и маркетинговые факты из любого исходящего webhook.',
    'Leads, opportunities, bookings, orders, payments and marketing facts from any outbound webhook.',
  ),
  notes: L(
    'AERA выдаёт URL и одноразово показывает X-AERA-Token. Отправитель должен преобразовать событие в AERA Generic Event.',
    'AERA issues a URL and shows X-AERA-Token once. The sender must transform its event to the AERA Generic Event format.',
  ),
  fields: [],
}

export const REQUIRED_DIRECT_PRESETS: readonly Preset[] = [umnico, genericWebhook]

export const REQUIRED_INTEGRATOR_PRESETS: readonly Preset[] = [
  yandexDirect,
  vkAds,
  googleAds,
  metaAds,
  tiktokAds,
  avitoAds,
  ga4,
  mangoOffice,
  sipuni,
  zadarma,
  telphin,
  jivo,
  wazzup,
  chat2desk,
  talkMe,
  unisender,
  sendpulse,
  dashamail,
  altegio,
  marquiz,
]

export const REQUIRED_PRESETS: readonly Preset[] = [
  ...REQUIRED_DIRECT_PRESETS,
  ...REQUIRED_INTEGRATOR_PRESETS,
]
