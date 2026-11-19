import {
  ACCOUNT,
  BASE_URL,
  currencyField,
  DIGITS,
  hostOf,
  L,
  secret,
  text,
  timezoneField,
  trimUrl,
  utmCampaignField,
  adChannelFields,
  adUtmMap,
  UUID,
} from './compile'
import type { ApiPreset, NativePreset, Preset } from './types'
import { planfixRestAccountHost } from './planfix-oauth'

/**
 * Systems popular in Russia and the CIS. Every `api` preset follows the cited public
 * documentation; `build` returns plain configuration for the provider-neutral REST connector.
 */

const amocrm: NativePreset = {
  id: 'amocrm',
  name: 'amoCRM',
  category: 'crm',
  region: 'ru',
  method: 'native',
  connectorKey: 'amocrm',
  docsUrl: 'https://www.amocrm.ru/developers/content/crm_platform/api-reference',
  reads: L(
    'Сделки, этапы воронок и суммы сделок (ожидаемая выручка).',
    'Deals, pipeline stages and deal values (expected revenue).',
  ),
  fields: [
    text(
      'address',
      L('Адрес аккаунта', 'Account address'),
      L('Например, mycompany.amocrm.ru.', 'For example mycompany.amocrm.ru.'),
      { pattern: ACCOUNT, placeholder: 'mycompany.amocrm.ru' },
    ),
    secret(
      'accessToken',
      'token',
      L('Долгосрочный токен', 'Long-lived token'),
      L(
        'amoCRM → Настройки → Интеграции → Создать интеграцию (внешняя) → Ключи и доступы → Долгосрочный токен.',
        'amoCRM → Settings → Integrations → Create integration (external) → Keys and scopes → Long-lived token.',
      ),
    ),
  ],
}

const bitrix24: ApiPreset = {
  id: 'bitrix24',
  name: 'Битрикс24',
  category: 'crm',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://apidocs.bitrix24.ru/api-reference/crm/deals/crm-deal-list.html',
  reads: L(
    'Сделки (сумма, валюта, стадия), лиды и контакты CRM, а также время и направление писем по сделкам (без текста писем) через входящий вебхук.',
    'CRM deals (amount, currency, stage), leads and contacts, plus the time and direction of deal e-mails (never their text) through an inbound webhook.',
  ),
  notes: L(
    'Вебхуку достаточно права «CRM (crm)». Битрикс24 отдаёт по 50 записей за запрос.',
    'The webhook only needs the "CRM (crm)" scope. Bitrix24 returns 50 records per request.',
  ),
  fields: [
    text(
      'portal',
      L('Адрес портала', 'Portal address'),
      L('Например, mycompany.bitrix24.ru.', 'For example mycompany.bitrix24.ru.'),
      { pattern: ACCOUNT, placeholder: 'mycompany.bitrix24.ru' },
    ),
    secret(
      'webhook',
      'token',
      L('Код входящего вебхука', 'Inbound webhook code'),
      L(
        'Разработчикам → Другое → Входящий вебхук, права «CRM». Из адреса https://портал/rest/1/abc123/ скопируйте часть 1/abc123.',
        'Developer resources → Other → Inbound webhook with the "CRM" scope. From https://portal/rest/1/abc123/ copy the part 1/abc123.',
      ),
    ),
  ],
  // OAuth apps call REST with the token in the `auth` parameter (apidocs.bitrix24.ru/settings/oauth).
  oauth: { client: 'bitrix24', paramName: 'auth' },
  build: (v) => {
    const list = (key: string, entityType: string, path: string) => ({
      key,
      entityType,
      path,
      query: { 'order[ID]': 'ASC' },
      responseRoot: 'result',
      pagination: { kind: 'offset', offsetParam: 'start' },
      pageSize: 50,
      idPath: 'ID',
      createdAtPath: 'DATE_CREATE',
      updatedAtPath: 'DATE_MODIFY',
      updatedSinceParam: 'filter[>DATE_MODIFY]',
    })
    return {
      baseUrl: `https://${hostOf(v['portal'])}/rest`,
      auth: { kind: 'path_secret' },
      resources: [
        // Deals of funnel N > 0 have STAGE_ID `C<N>:<STATUS>` (crm.deal.list: CATEGORY_ID 1,
        // STAGE_ID `C1:NEW`), the default funnel a plain `<STATUS>`.
        { ...list('deals', 'opportunity', '/crm.deal.list.json'), statusFormat: 'pipeline_prefix' },
        // Leads have no funnels: STATUS_ID is used as is. In the simple CRM mode (without
        // leads) crm.settings.mode.get returns 2, classic mode 1; no error code of crm.lead.list
        // is documented for that mode, so errors are never read as "leads switched off". A user
        // without read rights on leads ("Access denied.", 403) still gets deals and contacts:
        // leads are skipped as unknown with their own warning instead of failing the sync.
        {
          ...list('leads', 'lead', '/crm.lead.list.json'),
          availability: {
            path: '/crm.settings.mode.get.json',
            valuePath: 'result',
            available: ['1'],
            unavailable: ['2'],
            onDenied: 'skip',
          },
        },
        list('contacts', 'customer', '/crm.contact.list.json'),
        // R05: CRM e-mail activities as metadata for the reply SLA (crm.activity.list, TYPE_ID 4 =
        // e-mail; DIRECTION 1 incoming, 2 outgoing; OWNER_TYPE_ID 2 = deal). Only the ids, times,
        // direction and links are mapped: SUBJECT and DESCRIPTION are never read into AERA.
        // Activities have no DATE_MODIFY; LAST_UPDATED is their change time.
        {
          ...list('emails', 'communication', '/crm.activity.list.json'),
          // `select` asks Bitrix24 for these fields only, so the e-mail body never even crosses
          // the wire into AERA's raw event store.
          query: {
            'order[ID]': 'ASC',
            'filter[TYPE_ID]': '4',
            ...Object.fromEntries(
              [
                'ID',
                'OWNER_ID',
                'OWNER_TYPE_ID',
                'DIRECTION',
                'COMPLETED',
                'CREATED',
                'LAST_UPDATED',
              ].map((field, index) => [`select[${index}]`, field]),
            ),
          },
          createdAtPath: 'CREATED',
          updatedAtPath: 'LAST_UPDATED',
          updatedSinceParam: 'filter[>LAST_UPDATED]',
        },
      ],
      fieldMaps: {
        deals: {
          label: { path: 'TITLE' },
          amount: { path: 'OPPORTUNITY', unit: 'major' },
          currency: { path: 'CURRENCY_ID' },
          status: { path: 'STAGE_ID' },
          relations: {
            customer: { path: 'CONTACT_ID', target: 'contacts' },
            lead: { path: 'LEAD_ID', target: 'leads' },
          },
        },
        leads: {
          label: { path: 'TITLE' },
          status: { path: 'STATUS_ID' },
          relations: { customer: { path: 'CONTACT_ID', target: 'contacts' } },
        },
        contacts: { label: { path: 'NAME' } },
        emails: {
          messageDirection: { path: 'DIRECTION', incoming: ['1'], outgoing: ['2'] },
          messageClosed: { path: 'COMPLETED', values: ['Y'] },
          relations: {
            outcome: {
              path: 'OWNER_ID',
              target: 'deals',
              when: { path: 'OWNER_TYPE_ID', values: ['2'] },
            },
          },
        },
      },
      statusMaps: {
        // APOLOGY is the second built-in failure stage of every funnel («Анализ причины провала»).
        opportunity: { NEW: 'created', WON: 'completed', LOSE: 'lost', APOLOGY: 'lost' },
        lead: { NEW: 'created', CONVERTED: 'completed', JUNK: 'lost' },
      },
    }
  },
}

const retailcrm: ApiPreset = {
  id: 'retailcrm',
  name: 'RetailCRM',
  category: 'ecommerce',
  region: 'ru',
  method: 'api',
  account: ['account'],
  docsUrl: 'https://docs.retailcrm.ru/Developers/API/APIVersions/APIv5',
  reads: L(
    'Заказы (сумма, статус, клиент) и клиенты.',
    'Orders (total, status, customer) and customers.',
  ),
  fields: [
    text(
      'account',
      L('Адрес системы', 'Account address'),
      L('Например, mycompany.retailcrm.ru.', 'For example mycompany.retailcrm.ru.'),
      { pattern: ACCOUNT, placeholder: 'mycompany.retailcrm.ru' },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'Администрирование → Интеграция → Ключи доступа к API → Добавить; достаточно прав на чтение заказов и клиентов.',
        'Administration → Integration → API access keys → Add; read access to orders and customers is enough.',
      ),
    ),
    currencyField(),
    timezoneField(),
  ],
  build: (v) => ({
    baseUrl: `https://${hostOf(v['account'], 'retailcrm.ru')}/api/v5`,
    auth: { kind: 'api_key_header', headerName: 'X-API-KEY' },
    timezone: v['timezone']!,
    resources: [
      {
        key: 'orders',
        entityType: 'order',
        path: '/orders',
        responseRoot: 'orders',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'limit', firstPage: 1 },
        pageSize: 100,
        idPath: 'id',
        createdAtPath: 'createdAt',
      },
      {
        key: 'customers',
        entityType: 'customer',
        path: '/customers',
        responseRoot: 'customers',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'limit', firstPage: 1 },
        pageSize: 100,
        idPath: 'id',
        createdAtPath: 'createdAt',
      },
    ],
    fieldMaps: {
      orders: {
        amount: { path: 'totalSumm', unit: 'major' },
        currency: { fixed: v['currency']! },
        status: { path: 'status' },
        relations: { customer: { path: 'customer.id', target: 'customers' } },
      },
      customers: { label: { path: 'firstName' } },
    },
    statusMaps: {
      order: { new: 'created', complete: 'completed', 'cancel-other': 'cancelled' },
    },
  }),
}

const ONEC_CONFIGURATIONS = {
  /** «Управление торговлей 11», «Комплексная автоматизация 2», «1С:ERP». */
  ut11: {
    orders: 'Document_ЗаказКлиента',
    payments: 'Document_ПоступлениеБезналичныхДенежныхСредств',
    customers: 'Catalog_Партнеры',
    customerKey: 'Партнер_Key',
  },
  /** «Управление нашей фирмой». */
  unf: {
    orders: 'Document_ЗаказПокупателя',
    payments: 'Document_ПоступлениеНаСчет',
    customers: 'Catalog_Контрагенты',
    customerKey: 'Контрагент_Key',
  },
} as const

const onec: ApiPreset = {
  id: 'onec_odata',
  name: '1С:Предприятие (OData)',
  category: 'accounting',
  region: 'ru',
  method: 'api',
  account: ['baseUrl'],
  docsUrl: 'https://its.1c.ru/db/v8326doc#bookmark:dev:TI000001358',
  reads: L(
    'Заказы клиентов, безналичные поступления (проведённые) и партнёров/контрагентов через стандартный интерфейс OData.',
    'Customer orders, posted bank receipts and counterparties through the standard OData interface.',
  ),
  notes: L(
    'Публикация базы на веб-сервере с включённым OData и пользователь только с правом чтения. Адрес из локальной сети подключается только после разрешения администратора AERA.',
    'The infobase must be published with OData enabled and a read-only user. A local-network address works only after the AERA operator allows it.',
  ),
  fields: [
    text(
      'baseUrl',
      L('Адрес публикации базы', 'Infobase publication URL'),
      L(
        'Адрес, по которому база открывается в браузере, например https://1c.company.ru/trade.',
        'The URL the infobase opens at in a browser, e.g. https://1c.company.ru/trade.',
      ),
      { pattern: BASE_URL, placeholder: 'https://1c.company.ru/trade' },
    ),
    text(
      'configuration',
      L('Конфигурация', 'Configuration'),
      L('Определяет имена документов OData.', 'Determines the OData document names.'),
      {
        default: 'ut11',
        options: [
          { value: 'ut11', label: L('УТ 11 / КА 2 / ERP', 'Trade 11 / CA 2 / ERP') },
          { value: 'unf', label: L('Управление нашей фирмой', 'Small business (UNF)') },
        ],
      },
    ),
    secret(
      'username',
      'username',
      L('Пользователь 1С', '1C user'),
      L(
        'Отдельный пользователь с ролью только на чтение и правом «Стандартный интерфейс OData».',
        'A separate read-only user with the "Standard OData interface" right.',
      ),
    ),
    secret(
      'password',
      'password',
      L('Пароль', 'Password'),
      L('Пароль этого пользователя.', 'The password of that user.'),
    ),
    currencyField(),
    timezoneField(),
  ],
  build: (v) => {
    const c = ONEC_CONFIGURATIONS[v['configuration'] as keyof typeof ONEC_CONFIGURATIONS]
    const entity = (name: string) => `/odata/standard.odata/${encodeURIComponent(name)}`
    const resource = (key: string, entityType: string, name: string, dated: boolean) => ({
      key,
      entityType,
      path: entity(name),
      query: { $format: 'json', ...(dated ? { $orderby: 'Date' } : {}) },
      responseRoot: 'value',
      pagination: { kind: 'offset', offsetParam: '$skip', limitParam: '$top' },
      pageSize: 100,
      idPath: 'Ref_Key',
      ...(dated ? { createdAtPath: 'Date' } : {}),
      recordFilter: { path: 'DeletionMark', values: ['false'] },
    })
    return {
      baseUrl: trimUrl(v['baseUrl']),
      auth: { kind: 'basic' },
      timezone: v['timezone']!,
      resources: [
        resource('orders', 'order', c.orders, true),
        resource('payments', 'payment', c.payments, true),
        resource('customers', 'customer', c.customers, false),
      ],
      fieldMaps: {
        orders: {
          label: { path: 'Number' },
          amount: { path: 'СуммаДокумента', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'Статус' },
          relations: { customer: { path: c.customerKey, target: 'customers' } },
        },
        payments: {
          amount: { path: 'СуммаДокумента', unit: 'major' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'Posted', values: ['true'] },
        },
        customers: { label: { path: 'Description' } },
      },
      statusMaps: {
        order: {
          НеСогласован: 'created',
          Согласован: 'qualified',
          КОбеспечению: 'committed',
          КОтгрузке: 'committed',
          Закрыт: 'completed',
        },
      },
    }
  },
}

const moysklad: ApiPreset = {
  id: 'moysklad',
  accountLogin: {
    fields: [
      secret(
        'login',
        'username',
        L('Логин МойСклад', 'MoySklad login'),
        L(
          'Логин пользователя МойСклад, например employee@company.',
          'Your MoySklad user login, e.g. employee@company.',
        ),
      ),
      {
        ...secret(
          'password',
          'password',
          L('Пароль', 'Password'),
          L('Пароль этого пользователя.', 'This user’s password.'),
        ),
        trim: false,
      },
    ],
    notice: L(
      'Войдите в МойСклад. AERA проверит доступ и автоматически начнёт загрузку. Логин и пароль сохраняются на сервере в зашифрованном виде. Используйте пользователя с правами на чтение.',
      'Sign in to MoySklad. AERA checks access and starts importing automatically. Your login and password are stored encrypted on the server. Use a read-only user.',
    ),
  },
  name: 'МойСклад',
  category: 'ecommerce',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://dev.moysklad.ru/doc/api/remap/1.2/',
  reads: L(
    'Заказы с позициями, поступления денег, розничные продажи и возвраты, контрагенты, товары и остатки, модификации, услуги, комплекты и склады.',
    'Orders with their lines, incoming payments, retail sales and returns, counterparties, products and stock, variants, services, bundles and stores.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Токен доступа', 'Access token'),
      L(
        'Настройки → Пользователи → выберите пользователя с правами на чтение → Токены → Создать токен.',
        'Settings → Users → pick a read-only user → Tokens → Create token.',
      ),
    ),
    currencyField(),
  ],
  build: (v) => {
    const list = (key: string, entityType: string, path: string, expand: string) => ({
      key,
      entityType,
      path,
      query: { ...(expand ? { expand } : {}), order: 'created,asc' },
      responseRoot: 'rows',
      pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
      // expand works with at most 100 rows per request.
      pageSize: 100,
      // A page of 100 expanded documents takes MoySklad 10+ seconds.
      timeoutMs: 30_000,
      idPath: 'id',
      createdAtPath: 'created',
      updatedAtPath: 'updated',
      // The owner's token can have uneven rights: a single 403 must not hide other resources.
      onDenied: 'skip' as const,
    })
    return {
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      auth: { kind: 'bearer' },
      // JSON API 1.2 answers 400 (error 1062) to any other Accept value.
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      // The JSON API writes all dates in Moscow time without an offset.
      timezone: '+03:00',
      resources: [
        list('orders', 'order', '/entity/customerorder', 'state,agent'),
        list('payments', 'payment', '/entity/paymentin', 'agent'),
        // Point-of-sale receipts are paid on the spot; cash-desk orders (cashin) only collect the
        // same shift takings again, so they are not read.
        // Expanding the linked order makes MoySklad answer in ~30 s, so the order link is not read.
        list('retail', 'payment', '/entity/retaildemand', 'agent'),
        list('retail_returns', 'payment', '/entity/retailsalesreturn', 'agent'),
        list('counterparties', 'customer', '/entity/counterparty', 'owner'),
        // Safe reference-only reads. Never map invoices, outgoing payments or stock movements
        // onto canonical paid revenue or orders: that would inflate business metrics.
        list('products', 'product_or_service', '/entity/product', ''),
        list('variants', 'product_or_service', '/entity/variant', ''),
        list('services', 'product_or_service', '/entity/service', ''),
        list('bundles', 'product_or_service', '/entity/bundle', ''),
        list('stores', 'location', '/entity/store', ''),
      ],
      fieldMaps: {
        orders: {
          label: { path: 'name' },
          amount: { path: 'sum', unit: 'minor' },
          currency: { fixed: v['currency']! },
          // Custom states (e.g. «Собран ОПЛАЧЕН») resolve through their MoySklad stateType.
          status: { path: 'state.name', classPath: 'state.stateType' },
          relations: { customer: { path: 'agent.id', target: 'counterparties' } },
        },
        payments: {
          amount: { path: 'sum', unit: 'minor' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'applicable', values: ['true'] },
          relations: {
            customer: { path: 'agent.id', target: 'counterparties' },
            // The order the payment pays, as MoySklad links it («Связанные документы»). It comes as
            // a link without expand, so it costs no extra request (06.11: 319 payments had no deal).
            outcome: {
              path: 'operations[0].meta.href',
              target: 'orders',
              idFromHref: true,
              when: { path: 'operations[0].meta.type', values: ['customerorder'] },
            },
          },
        },
        retail: {
          label: { path: 'name' },
          amount: { path: 'sum', unit: 'minor' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'applicable', values: ['true'] },
          relations: { customer: { path: 'agent.id', target: 'counterparties' } },
        },
        retail_returns: {
          label: { path: 'name' },
          amount: { path: 'sum', unit: 'minor' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'applicable', values: ['true'] },
          refund: { path: 'meta.type', values: ['retailsalesreturn'] },
          relations: { customer: { path: 'agent.id', target: 'counterparties' } },
        },
        counterparties: { label: { path: 'name' } },
        products: { label: { path: 'name' } },
        variants: { label: { path: 'name' } },
        services: { label: { path: 'name' } },
        bundles: { label: { path: 'name' } },
        stores: { label: { path: 'name' } },
      },
      statusMaps: {
        order: {
          Новый: 'created',
          Подтвержден: 'committed',
          Собран: 'committed',
          Отгружен: 'committed',
          Доставлен: 'completed',
          Завершен: 'completed',
          Возврат: 'refunded',
          Отменен: 'cancelled',
          // Any other state by its type: final success, final failure, or still in progress.
          '@Successful': 'completed',
          '@Unsuccessful': 'cancelled',
          '@Regular': 'committed',
        },
      },
    }
  },
}

const yclients: ApiPreset = {
  id: 'yclients',
  name: 'YCLIENTS',
  category: 'booking',
  region: 'ru',
  method: 'api',
  account: ['companyId'],
  docsUrl: 'https://developers.yclients.com/ru/',
  reads: L(
    'Записи клиентов: дата визита, статус посещения (пришёл / не пришёл / подтвердил).',
    'Client appointments: visit time and attendance status (arrived / no-show / confirmed).',
  ),
  notes: L(
    'Стоимость записи в API разбита по услугам, поэтому сумма не передаётся (будет «—»).',
    'The API splits appointment cost by service, so no total is read (shown as "—").',
  ),
  fields: [
    text(
      'companyId',
      L('ID филиала', 'Location (company) ID'),
      L(
        'Число в адресе журнала записи: yclients.com/timetable/123456.',
        'The number in the schedule URL: yclients.com/timetable/123456.',
      ),
      { pattern: DIGITS, placeholder: '123456' },
    ),
    secret(
      'partnerToken',
      'token',
      L('Партнёрский токен', 'Partner token'),
      L(
        'Выдаётся в кабинете разработчика YCLIENTS (developers.yclients.com) после регистрации интеграции.',
        'Issued in the YCLIENTS developer account (developers.yclients.com) after registering an integration.',
      ),
    ),
    secret(
      'userToken',
      'apiKey',
      L('Пользовательский токен', 'User token'),
      L(
        'Получается методом авторизации пользователя (/api/v1/auth) для сотрудника с правом просмотра журнала.',
        'Obtained via the user auth method (/api/v1/auth) for a staff member allowed to view the schedule.',
      ),
    ),
  ],
  build: (v) => ({
    baseUrl: 'https://api.yclients.com/api/v1',
    auth: {
      kind: 'header_template',
      headerName: 'Authorization',
      template: 'Bearer {{secret:token}}, User {{secret:apiKey}}',
    },
    staticHeaders: { Accept: 'application/vnd.yclients.v2+json' },
    resources: [
      {
        key: 'records',
        entityType: 'booking',
        path: `/records/${v['companyId']}`,
        responseRoot: 'data',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'count', firstPage: 1 },
        pageSize: 100,
        idPath: 'id',
        createdAtPath: 'create_date',
        updatedAtPath: 'last_change_date',
        updatedSinceParam: 'changed_after',
        dateFormat: 'date',
        recordFilter: { path: 'deleted', values: ['false'] },
      },
    ],
    fieldMaps: { records: { status: { path: 'attendance' } } },
    statusMaps: {
      booking: { '0': 'created', '2': 'committed', '1': 'completed', '-1': 'lost' },
    },
  }),
}

/** Only documented SQNS Swagger API hosts. app3.sqns.ru is the web UI, not a verified API base. */
const SQNS_HOST = /^(?:https?:\/\/)?(?:crm2|crm3)(?:\.sqns\.ru)?\/?$/i

const sqns: ApiPreset = {
  id: 'sqns',
  name: 'SQNS',
  category: 'booking',
  region: 'ru',
  method: 'api',
  account: ['server'],
  docsUrl: 'https://sqns.ru/support-center/point8/api_btx_amo',
  reads: L(
    'Визиты и записи SQNS: доступ к API требует отдельного подтверждения со стороны SQNS.',
    'SQNS visits and appointments: API access requires separate confirmation from SQNS.',
  ),
  notes: L(
    'Сначала клиника запрашивает активацию API Key у поддержки SQNS. В Swagger Auth сотрудник, для которого включён API, получает токен. В AERA вводится именно токен из ответа Auth, а не сам API Key или пароль сотрудника. Истечение токена требует нового токена; срок его действия SQNS не подтверждён. Подключение и состав полей проверяются фактическим чтением; стоимость визита не равна оплаченной выручке.',
    'The clinic first requests API Key activation from SQNS support. The API-enabled staff member then obtains a token from Swagger Auth. Paste that Auth response token into AERA, not the API Key itself or the staff password. An expired token must be replaced; SQNS has not confirmed its lifetime. Data access requires a real first read, and visit cost is not verified paid revenue.',
  ),
  keySteps: L(
    'Запросите API Key для сотрудника в support@sqns.ru, затем откройте SQNS Swagger → Auth → Execute и скопируйте поле token. Не передавайте пароль сотрудника в AERA.',
    'Request API Key activation for the staff member from support@sqns.ru, then use SQNS Swagger → Auth → Execute and copy the token field. Do not share the staff password with AERA.',
  ),
  fields: [
    text(
      'server',
      L('Сервер SQNS', 'SQNS server'),
      L(
        'Укажите сервер API из официального Swagger: crm3.sqns.ru («Дента») либо crm2.sqns.ru («Клиника онлайн»). app3.sqns.ru — адрес кабинета, его API-путь не подтверждён; не вставляйте его сюда.',
        'Use the documented Swagger API server: crm3.sqns.ru (Denta) or crm2.sqns.ru (Clinic Online). app3.sqns.ru is a browser login host, not a verified API endpoint.',
      ),
      { default: 'crm3.sqns.ru', pattern: SQNS_HOST, placeholder: 'crm3.sqns.ru' },
    ),
    secret(
      'accessToken',
      'token',
      L('API-токен SQNS', 'SQNS API token'),
      L(
        'После выдачи API Key поддержкой SQNS получите токен через Swagger → Auth. Вставьте поле token из ответа, без слова Bearer. Это не сам API Key и не пароль от SQNS.',
        'After SQNS support activates API Key access, obtain a token via Swagger → Auth. Paste the response token without the Bearer prefix. This is neither the API Key itself nor the SQNS password.',
      ),
    ),
    currencyField(),
  ],
  build: (v) => {
    return {
      baseUrl: `https://${hostOf(v['server'], 'sqns.ru')}/api/v2`,
      // Official docs distinguish API Key activation from the token returned by Swagger Auth.
      // The user supplies that token; AERA never stores or sends an SQNS login password.
      auth: { kind: 'bearer' },
      // No cash-desk payments: SQNS has not confirmed which ones are real money (#352), and a payment
      // without a confirmation rule is rejected by the mapping. Restore them with a confirmed rule.
      resources: [
        {
          key: 'clients',
          entityType: 'customer',
          path: '/client',
          responseRoot: 'data',
          pagination: { kind: 'page', pageParam: 'page', sizeParam: 'perPage', firstPage: 1 },
          pageSize: 100,
          idPath: 'id',
        },
        {
          key: 'visits',
          entityType: 'booking',
          path: '/visit',
          query: { dateFrom: '{{since}}', dateTill: '{{now}}' },
          dateFormat: 'date',
          responseRoot: 'data',
          pagination: { kind: 'page', pageParam: 'page', sizeParam: 'perPage', firstPage: 1 },
          pageSize: 100,
          idPath: 'id',
          createdAtPath: 'create_date',
          updatedAtPath: 'update_date',
          recordFilter: { path: 'deleted', values: ['false'] },
        },
      ],
      fieldMaps: {
        clients: {},
        visits: {
          amount: { path: 'totalCost', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'attendance' },
          relations: { customer: { path: 'clientId', target: 'clients' } },
        },
      },
      statusMaps: {
        // attendance: -1 cancelled, 0 not confirmed, 1 the client came, 2 confirmed.
        booking: { '0': 'created', '2': 'committed', '1': 'completed', '-1': 'cancelled' },
      },
    }
  },
}

const RENOVATIO_CLOUD = 'https://app.rnova.org'

const renovatio: ApiPreset = {
  id: 'renovatio',
  name: 'Renovatio',
  category: 'booking',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://rnova.ru/',
  reads: L(
    'Записи пациентов: ФИО, дата, врач, статус и стоимость визита.',
    'Patient appointments: full name, time, doctor, status and visit value.',
  ),
  notes: L(
    'Стоимость визита — сумма услуг по записи, а не оплата. Статусы, кроме «upcoming», сопоставьте с исходами в настройках маппинга.',
    'The visit value is the sum of its services, not a payment. Map statuses other than "upcoming" to outcomes in the mapping settings.',
  ),
  fields: [
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'МИС Renovatio → Настройки → Интеграции → API: ключ, которому открыт метод getAppointments.',
        'Renovatio → Settings → Integrations → API: a key that may call getAppointments.',
      ),
    ),
    text(
      'baseUrl',
      L('Адрес МИС', 'MIS address'),
      L(
        'Оставьте app.rnova.org для облачной версии; для своей установки — её адрес.',
        'Keep app.rnova.org for the cloud version; for a self-hosted install, its address.',
      ),
      { default: RENOVATIO_CLOUD, pattern: BASE_URL, placeholder: RENOVATIO_CLOUD },
    ),
    text(
      'clinicId',
      L('ID филиала', 'Clinic ID'),
      L(
        'Необязательно: только записи одного филиала. Пусто — все филиалы.',
        'Optional: only one clinic’s appointments. Empty reads every clinic.',
      ),
      { optional: true, pattern: DIGITS },
    ),
    currencyField(),
    timezoneField(),
  ],
  build: (v) => ({
    baseUrl: `${trimUrl(v['baseUrl'] || RENOVATIO_CLOUD).replace(/\/api\/public$/, '')}/api/public`,
    auth: { kind: 'body_template', fields: ['apiKey'] },
    timezone: v['timezone']!,
    resources: [
      {
        key: 'appointments',
        entityType: 'booking',
        path: '/getAppointments',
        method: 'POST',
        bodyEncoding: 'form',
        body: {
          api_key: '{{secret:apiKey}}',
          date_updated_from: '{{since}}',
          date_updated_to: '{{now}}',
          ...(v['clinicId'] ? { clinic_id: v['clinicId'] } : {}),
        },
        // The API has no paging: one day of changes per request keeps every answer small.
        window: 'daily',
        maxLookbackDays: 365,
        dateFormat: 'dmy_dot',
        fixedPageSize: 5_000,
        errorEnvelope: { path: 'error', values: ['1'], statusPath: 'data.code' },
        responseRoot: 'data',
        pagination: { kind: 'none' },
        pageSize: 200,
        idPath: 'id',
        createdAtPath: 'date_created',
        updatedAtPath: 'date_updated',
        timestampFormat: 'dmy',
      },
    ],
    fieldMaps: {
      appointments: {
        amount: { path: 'sum_value', unit: 'major' },
        currency: { fixed: v['currency']! },
        status: { path: 'status' },
        label: { path: 'patient_name' },
      },
    },
    statusMaps: { booking: { upcoming: 'committed' } },
  }),
}

const salesap: ApiPreset = {
  id: 'salesap',
  name: 'SalesapCRM (S2)',
  category: 'crm',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://app.salesap.ru/api/v1',
  reads: L('Сделки (сумма, этап) и контакты.', 'Deals (amount, stage) and contacts.'),
  notes: L(
    'Этапы приходят как идентификаторы; сопоставьте их с исходами в настройках маппинга.',
    'Stages arrive as ids; map them to outcomes in the mapping settings.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('API-токен', 'API token'),
      L(
        'Профиль пользователя → API → Сгенерировать токен (лучше для пользователя с правами только на чтение).',
        'User profile → API → Generate token (preferably for a read-only user).',
      ),
    ),
    currencyField(),
  ],
  build: (v) => {
    const list = (key: string, entityType: string, path: string) => ({
      key,
      entityType,
      path,
      responseRoot: 'data',
      pagination: {
        kind: 'page',
        pageParam: 'page[number]',
        sizeParam: 'page[size]',
        firstPage: 1,
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'attributes.created-at',
      updatedAtPath: 'attributes.updated-at',
    })
    return {
      baseUrl: 'https://app.salesap.ru/api/v1',
      auth: { kind: 'bearer' },
      staticHeaders: { Accept: 'application/vnd.api+json' },
      resources: [
        list('deals', 'opportunity', '/deals'),
        list('contacts', 'customer', '/contacts'),
      ],
      fieldMaps: {
        deals: {
          label: { path: 'attributes.name' },
          amount: { path: 'attributes.amount', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'relationships.stage.data.id' },
        },
        contacts: { label: { path: 'attributes.first-name' } },
      },
    }
  },
}

const moyklass: ApiPreset = {
  id: 'moyklass',
  name: 'Мой Класс',
  category: 'crm',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://api.moyklass.com/',
  reads: L(
    'Учеников, записи в группы (цена, статус) и платежи с возвратами.',
    'Students, group enrolments (price, status) and payments with refunds.',
  ),
  fields: [
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ компании', 'Company API key'),
      L(
        'Настройки → Интеграции → API → Создать ключ. AERA сама получает по нему временный токен.',
        'Settings → Integrations → API → Create key. AERA exchanges it for a short-lived token.',
      ),
    ),
    currencyField(),
  ],
  build: (v) => {
    const list = (
      key: string,
      entityType: string,
      path: string,
      root: string,
      created: string,
    ) => ({
      key,
      entityType,
      path,
      responseRoot: root,
      pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: created,
    })
    return {
      baseUrl: 'https://api.moyklass.com/v1/company',
      auth: {
        kind: 'token_exchange',
        path: '/auth/getToken',
        body: { apiKey: '{{secret:apiKey}}' },
        fields: ['apiKey'],
        tokenPath: 'accessToken',
        headerName: 'x-access-token',
        template: '{{access_token}}',
        ttlSeconds: 3_000,
      },
      resources: [
        {
          ...list('users', 'customer', '/users', 'users', 'createdAt'),
          updatedAtPath: 'updatedAt',
        },
        { ...list('joins', 'booking', '/joins', 'joins', 'createdAt'), updatedAtPath: 'updatedAt' },
        {
          ...list('payments', 'payment', '/payments', 'payments', 'date'),
          recordFilter: { path: 'optype', values: ['income', 'refund'] },
        },
      ],
      fieldMaps: {
        users: { label: { path: 'name' } },
        joins: {
          amount: { path: 'price', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'statusId' },
          relations: { customer: { path: 'userId', target: 'users' } },
        },
        payments: {
          amount: { path: 'summa', unit: 'major' },
          currency: { fixed: v['currency']! },
          confirmed: { always: true },
          refund: { path: 'optype', values: ['refund'] },
          relations: { customer: { path: 'userId', target: 'users' } },
        },
      },
    }
  },
}

const planfix: ApiPreset = {
  id: 'planfix',
  name: 'Планфикс',
  category: 'crm',
  region: 'ru',
  method: 'api',
  account: ['account'],
  docsUrl: 'https://help.planfix.com/restapidocs/',
  reads: L(
    'Задачи/сделки (статус, контрагент) и контакты.',
    'Tasks/deals (status, counterparty) and contacts.',
  ),
  fields: [
    text(
      'account',
      L('Адрес аккаунта', 'Account address'),
      L('Например, mycompany.planfix.ru.', 'For example mycompany.planfix.ru.'),
      { pattern: ACCOUNT, placeholder: 'mycompany.planfix.ru' },
    ),
    secret(
      'token',
      'token',
      L('Токен REST API', 'REST API token'),
      L(
        'Управление аккаунтом → Интеграции → Доступ к REST API → Добавить токен с правами на чтение задач и контактов.',
        'Account management → Integrations → REST API access → Add a token with read access to tasks and contacts.',
      ),
    ),
  ],
  oauth: {
    client: 'planfix',
    authorize: { requireGrantedScopes: true },
    tokenResponse: { values: { account: 'account_url' } },
  },
  build: (v) => {
    const list = (
      key: string,
      entityType: string,
      path: string,
      root: string,
      fields: string,
      created: string,
      updated?: string,
    ) => ({
      key,
      entityType,
      path,
      method: 'POST',
      body: { offset: '{{offset}}', pageSize: '{{limit}}', fields },
      responseRoot: root,
      pagination: { kind: 'offset', in: 'body' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: created,
      ...(updated ? { updatedAtPath: updated } : {}),
    })
    return {
      baseUrl: `https://${planfixRestAccountHost(v['account'])}/rest`,
      auth: { kind: 'bearer' },
      resources: [
        list(
          'tasks',
          'opportunity',
          '/task/list',
          'tasks',
          'id,name,status,dateTime,counterparty',
          'dateTime.datetime',
        ),
        list(
          'contacts',
          'customer',
          '/contact/list',
          'contacts',
          'id,name,lastname,createdDate,dateOfLastUpdate',
          'createdDate.datetime',
          'dateOfLastUpdate.datetime',
        ),
      ],
      fieldMaps: {
        tasks: {
          label: { path: 'name' },
          status: { path: 'status.name' },
          relations: { customer: { path: 'counterparty.id', target: 'contacts' } },
        },
        contacts: { label: { path: 'name' } },
      },
      statusMaps: {
        opportunity: {
          Новая: 'created',
          'В работе': 'qualified',
          Выполненная: 'completed',
          Отклоненная: 'lost',
          Отмененная: 'cancelled',
        },
      },
    }
  },
}

const insales: ApiPreset = {
  id: 'insales',
  name: 'InSales',
  category: 'ecommerce',
  region: 'ru',
  method: 'api',
  account: ['shop'],
  docsUrl: 'https://api.insales.ru/',
  reads: L(
    'Заказы (сумма, статус доставки), оплаченные заказы как подтверждённые платежи и покупателей.',
    'Orders (total, fulfilment status), paid orders as confirmed payments, and customers.',
  ),
  fields: [
    text(
      'shop',
      L('Адрес магазина', 'Shop address'),
      L(
        'Технический адрес, например myshop.myinsales.ru.',
        'Technical address, e.g. myshop.myinsales.ru.',
      ),
      { pattern: ACCOUNT, placeholder: 'myshop.myinsales.ru' },
    ),
    secret(
      'identifier',
      'username',
      L('Идентификатор приложения', 'App identifier'),
      L(
        'Приложения → Разработчикам → Создать новый ключ доступа: поле «Идентификатор».',
        'Apps → For developers → Create access key: the "Identifier" field.',
      ),
    ),
    secret(
      'password',
      'password',
      L('Пароль приложения', 'App password'),
      L('Поле «Пароль» того же ключа доступа.', 'The "Password" field of the same access key.'),
    ),
    currencyField(),
  ],
  build: (v) => {
    const orders = (key: string, entityType: string) => ({
      key,
      entityType,
      path: '/orders.json',
      pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'created_at',
      updatedAtPath: 'updated_at',
      updatedSinceParam: 'updated_since',
    })
    return {
      baseUrl: `https://${hostOf(v['shop'], 'myinsales.ru')}/admin`,
      auth: { kind: 'basic' },
      resources: [
        orders('orders', 'order'),
        {
          ...orders('paid_orders', 'payment'),
          recordFilter: { path: 'financial_status', values: ['paid'] },
        },
        {
          key: 'clients',
          entityType: 'customer',
          path: '/clients.json',
          pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
          pageSize: 100,
          idPath: 'id',
          createdAtPath: 'created_at',
          updatedAtPath: 'updated_at',
        },
      ],
      fieldMaps: {
        orders: {
          label: { path: 'number' },
          amount: { path: 'total_price', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'fulfillment_status' },
          relations: { customer: { path: 'client.id', target: 'clients' } },
        },
        paid_orders: {
          amount: { path: 'total_price', unit: 'major' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'financial_status', values: ['paid'] },
          relations: {
            outcome: { path: 'id', target: 'orders' },
            customer: { path: 'client.id', target: 'clients' },
          },
        },
        clients: { label: { path: 'name' } },
      },
      statusMaps: {
        order: {
          new: 'created',
          accepted: 'committed',
          approved: 'committed',
          dispatched: 'committed',
          delivered: 'completed',
          returned: 'refunded',
          declined: 'cancelled',
        },
      },
    }
  },
}

const ozon: ApiPreset = {
  id: 'ozon',
  name: 'Ozon Seller',
  category: 'marketplace',
  region: 'ru',
  method: 'api',
  account: ['clientId'],
  docsUrl: 'https://docs.ozon.ru/api/seller/',
  reads: L(
    'Отправления FBS и FBO: статусы и даты заказов.',
    'FBS and FBO postings: order statuses and dates.',
  ),
  notes: L(
    'Цена в отправлениях указана по товарам, итога нет — сумма заказа не передаётся («—»).',
    'Postings carry per-product prices only, no total — the order amount is not read ("—").',
  ),
  fields: [
    text(
      'clientId',
      L('Client ID', 'Client ID'),
      L(
        'Личный кабинет продавца → Настройки → Seller API.',
        'Seller account → Settings → Seller API.',
      ),
      { pattern: DIGITS, placeholder: '123456' },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'Настройки → Seller API → Сгенерировать ключ с ролью «Только чтение» (Read only).',
        'Settings → Seller API → Generate a key with the "Read only" role.',
      ),
    ),
  ],
  build: (v) => {
    const postings = (key: string, path: string, root: string, created: string) => ({
      key,
      entityType: 'order',
      path,
      method: 'POST',
      body: {
        dir: 'ASC',
        filter: { since: '{{since}}', to: '{{now}}' },
        limit: '{{limit}}',
        offset: '{{offset}}',
      },
      responseRoot: root,
      pagination: { kind: 'offset', in: 'body' },
      pageSize: 100,
      idPath: 'posting_number',
      createdAtPath: created,
      maxLookbackDays: 360,
    })
    return {
      baseUrl: 'https://api-seller.ozon.ru',
      auth: { kind: 'api_key_header', headerName: 'Api-Key' },
      staticHeaders: { 'Client-Id': v['clientId']! },
      resources: [
        postings('fbs_postings', '/v3/posting/fbs/list', 'result.postings', 'in_process_at'),
        postings('fbo_postings', '/v2/posting/fbo/list', 'result', 'created_at'),
      ],
      fieldMaps: {
        fbs_postings: { status: { path: 'status' } },
        fbo_postings: { status: { path: 'status' } },
      },
      statusMaps: {
        order: {
          awaiting_registration: 'created',
          awaiting_packaging: 'committed',
          awaiting_deliver: 'committed',
          delivering: 'committed',
          delivered: 'completed',
          cancelled: 'cancelled',
        },
      },
    }
  },
}

const wildberries: ApiPreset = {
  id: 'wildberries',
  name: 'Wildberries',
  category: 'marketplace',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://dev.wildberries.ru/openapi/orders-fbs',
  reads: L(
    'Сборочные задания FBS: заказы и их стоимость.',
    'FBS assembly orders and their prices.',
  ),
  notes: L(
    'Заказы со складов WB (FBO) этим методом не отдаются. API отдаёт не более 30 дней истории.',
    'Orders shipped from WB warehouses (FBO) are not returned by this method. History is limited to 30 days.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Токен API', 'API token'),
      L(
        'Профиль → Настройки → Доступ к API → Создать токен с категорией «Маркетплейс» и уровнем «Только на чтение».',
        'Profile → Settings → API access → Create a token with the "Marketplace" category and read-only access.',
      ),
    ),
  ],
  build: () => ({
    baseUrl: 'https://marketplace-api.wildberries.ru',
    auth: { kind: 'header_template', headerName: 'Authorization', template: '{{secret:token}}' },
    resources: [
      {
        key: 'orders',
        entityType: 'order',
        path: '/api/v3/orders',
        responseRoot: 'orders',
        pagination: {
          kind: 'cursor',
          cursorParam: 'next',
          nextCursorPath: 'next',
          firstCursor: '0',
          sizeParam: 'limit',
        },
        pageSize: 200,
        idPath: 'id',
        createdAtPath: 'createdAt',
        updatedSinceParam: 'dateFrom',
        dateFormat: 'unix',
        maxLookbackDays: 30,
      },
    ],
    fieldMaps: {
      orders: { amount: { path: 'convertedPrice', unit: 'minor' }, currency: { fixed: 'RUB' } },
    },
  }),
}

const yookassa: ApiPreset = {
  id: 'yookassa',
  name: 'ЮKassa',
  category: 'payments',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://yookassa.ru/developers/api#get_payments_list',
  // yookassa.ru/developers/using-api/interaction-format names this page for the secret key.
  keyUrl: 'https://yookassa.ru/my/merchant/integration/api-keys',
  keySteps: L(
    'Интеграция → Ключи API: секретный ключ. shopId — в разделе Настройки → Магазин.',
    'Integration → API keys: the secret key. The shopId is under Settings → Shop.',
  ),
  reads: L(
    'Платежи (успешные — как подтверждённые) и возвраты.',
    'Payments (succeeded ones as confirmed) and refunds.',
  ),
  fields: [
    secret(
      'shopId',
      'username',
      L('shopId', 'shopId'),
      L(
        'Личный кабинет → Интеграция → Ключи API: shopId.',
        'Merchant profile → Integration → API keys: shopId.',
      ),
    ),
    secret(
      'secretKey',
      'password',
      L('Секретный ключ', 'Secret key'),
      L(
        'Там же: «Выпустить секретный ключ». Ключ используется только для чтения списков.',
        'Same page: "Issue secret key". It is used only to read lists.',
      ),
    ),
  ],
  build: () => {
    const list = (key: string, path: string) => ({
      key,
      entityType: 'payment',
      path,
      responseRoot: 'items',
      pagination: {
        kind: 'cursor',
        cursorParam: 'cursor',
        nextCursorPath: 'next_cursor',
        sizeParam: 'limit',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'created_at',
      updatedSinceParam: 'created_at.gte',
    })
    return {
      baseUrl: 'https://api.yookassa.ru/v3',
      auth: { kind: 'basic' },
      resources: [list('payments', '/payments'), list('refunds', '/refunds')],
      fieldMaps: {
        payments: {
          amount: { path: 'amount.value', unit: 'major' },
          currency: { path: 'amount.currency' },
          confirmed: { path: 'status', values: ['succeeded'] },
        },
        refunds: {
          amount: { path: 'amount.value', unit: 'major' },
          currency: { path: 'amount.currency' },
          confirmed: { path: 'status', values: ['succeeded'] },
          // Every record of this resource is a refund, whatever its status.
          refund: { path: 'status', values: ['pending', 'succeeded', 'canceled'] },
        },
      },
    }
  },
}

const cloudpayments: ApiPreset = {
  id: 'cloudpayments',
  name: 'CloudPayments',
  category: 'payments',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://developers.cloudpayments.ru/#vygruzka-spiska-tranzaktsiy-za-proizvolnyy-period',
  // developers.cloudpayments.ru: the back office is merchant.cloudpayments.ru; Public ID and
  // API Secret are in the site settings there.
  keyUrl: 'https://merchant.cloudpayments.ru',
  keySteps: L(
    'Личный кабинет → настройки сайта: Public ID и пароль для API (API Secret).',
    'Back office → site settings: Public ID and API password (API Secret).',
  ),
  reads: L(
    'Транзакции за период: завершённые оплаты как подтверждённые платежи.',
    'Transactions for a period: completed charges as confirmed payments.',
  ),
  fields: [
    secret(
      'publicId',
      'username',
      L('Public ID', 'Public ID'),
      L(
        'Личный кабинет → Сайты → Настройки → Public ID.',
        'Back office → Sites → Settings → Public ID.',
      ),
    ),
    secret(
      'apiSecret',
      'password',
      L('Пароль для API', 'API secret'),
      L('Там же: «Пароль для API».', 'Same page: "API secret".'),
    ),
  ],
  build: () => ({
    baseUrl: 'https://api.cloudpayments.ru',
    auth: { kind: 'basic' },
    resources: [
      {
        key: 'transactions',
        entityType: 'payment',
        path: '/v2/payments/list',
        method: 'POST',
        body: {
          CreatedDateGte: '{{since}}',
          CreatedDateLte: '{{now}}',
          PageNumber: '{{page}}',
          TimeZone: 'UTC',
        },
        responseRoot: 'Model',
        pagination: { kind: 'page', firstPage: 1, in: 'body' },
        // Fixed by the API: 100 records per page, oldest first.
        pageSize: 100,
        idPath: 'TransactionId',
        createdAtPath: 'CreatedDateIso',
      },
    ],
    fieldMaps: {
      transactions: {
        amount: { path: 'Amount', unit: 'major' },
        currency: { path: 'Currency' },
        confirmed: { path: 'Status', values: ['Completed'] },
      },
    },
  }),
}

const tbank: ApiPreset = {
  id: 'tbank',
  name: 'Т-Банк (Т-Бизнес, эквайринг)',
  category: 'payments',
  region: 'ru',
  method: 'api',
  account: ['accountNumber'],
  docsUrl: 'https://developer.tbank.ru/docs/api/get-api-v-1-statement',
  reads: L(
    'Подтверждённые банком поступления (Transaction) по выписке выбранного счёта, включая зачисленное возмещение по эквайрингу.',
    'Bank-confirmed (Transaction) incoming statement credits, including settled acquiring payouts.',
  ),
  notes: L(
    'AERA читает только разрешённые токеном операции по указанному счёту. Для выписки нужно право «Счета и выписки → Информация об операциях компании». Проверьте также список разрешённых IP. Другие права T-API не добавляют источники данных автоматически; авторизации и холды не считаются выручкой.',
    'AERA imports only the selected account statement when the token grants statement read permission and allows the server IP. Other T-API grants are not silently imported. Pending authorizations never count as revenue.',
  ),
  fields: [
    text(
      'accountNumber',
      L('Номер расчётного счёта', 'Account number'),
      L('20 цифр счёта в Т-Бизнесе.', 'The 20-digit account number in T-Business.'),
      { pattern: /^\d{20}$/ },
    ),
    secret(
      'token',
      'token',
      L('Токен T-API', 'T-API token'),
      L(
        'Т-Бизнес → Интеграции → T-API → Выпустить токен с правом «Счета и выписки → Информация об операциях компании». Также разрешите IP сервера AERA либо отключите проверку IP, если это допускает Т-Банк.',
        'T-Business → Integrations → T-API → Grant company statement read access and allow the AERA server IP (or disable the IP check if T-Bank permits it).',
      ),
    ),
    currencyField(),
  ],
  build: (v) => ({
    baseUrl: 'https://business.tbank.ru/openapi',
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'credits',
        entityType: 'payment',
        path: '/api/v1/statement',
        // The statement endpoint REQUIRES "from", including for the first-ever probe.
        // Bank statement history begins in June 2023. Sync history/watermark replaces this
        // floor via updatedSinceParam without altering the account identity.
        // Only settled Transaction operations may count as confirmed revenue.
        query: {
          accountNumber: v['accountNumber']!,
          from: '2023-06-01T00:00:00Z',
          to: '{{now}}',
          withBalances: 'false',
          operationStatus: 'Transaction',
        },
        responseRoot: 'operations',
        pagination: {
          kind: 'cursor',
          cursorParam: 'cursor',
          nextCursorPath: 'nextCursor',
          sizeParam: 'limit',
        },
        pageSize: 200,
        idPath: 'operationId',
        createdAtPath: 'operationDate',
        updatedSinceParam: 'from',
        recordFilter: { path: 'typeOfOperation', values: ['Credit'] },
      },
    ],
    fieldMaps: {
      credits: {
        amount: { path: 'operationAmount', unit: 'major' },
        currency: { fixed: v['currency']! },
        confirmed: { always: true },
      },
    },
  }),
}

const ecwid: ApiPreset = {
  id: 'ecwid',
  name: 'Ecwid',
  category: 'ecommerce',
  region: 'global',
  method: 'api',
  account: ['storeId'],
  docsUrl: 'https://api-docs.ecwid.com/reference/search-orders',
  reads: L(
    'Заказы (сумма, статус выполнения), оплаченные заказы как платежи и покупателей.',
    'Orders (total, fulfilment status), paid orders as payments, and customers.',
  ),
  fields: [
    text(
      'storeId',
      L('ID магазина', 'Store ID'),
      L(
        'Панель управления → внизу страницы «Store ID».',
        'Control panel → "Store ID" in the page footer.',
      ),
      { pattern: DIGITS },
    ),
    secret(
      'token',
      'token',
      L('Секретный токен', 'Secret token'),
      L(
        'Панель → Приложения → Мои приложения → ваше приложение → Секретный токен (права read_orders, read_customers). Проще — кнопка «Подключить через Ecwid», когда она доступна.',
        'Control panel → Apps → My apps → your app → Secret token (read_orders, read_customers). Simpler: the “Connect with Ecwid” button when available.',
      ),
    ),
    currencyField('USD'),
  ],
  // The token never expires and comes with the store it opens, so no store ID is asked. Ecwid
  // redirects with `store_id` and exchanges the code only at `/api/oauth/token/{store_id}`.
  oauth: {
    client: 'ecwid',
    callback: { values: { storeId: 'store_id' } },
    tokenPathValue: 'storeId',
    tokenResponse: {
      refreshTokenPath: false,
      expiresInPath: false,
      values: { storeId: 'store_id' },
    },
  },
  build: (v) => {
    const orders = (key: string, entityType: string) => ({
      key,
      entityType,
      path: '/orders',
      responseRoot: 'items',
      pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'createTimestamp',
      updatedAtPath: 'updateTimestamp',
      updatedSinceParam: 'updatedFrom',
      dateFormat: 'unix',
    })
    return {
      baseUrl: `https://app.ecwid.com/api/v3/${v['storeId']}`,
      auth: { kind: 'bearer' },
      resources: [
        orders('orders', 'order'),
        {
          ...orders('paid_orders', 'payment'),
          recordFilter: { path: 'paymentStatus', values: ['PAID'] },
        },
        {
          key: 'customers',
          entityType: 'customer',
          path: '/customers',
          responseRoot: 'items',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 100,
          idPath: 'id',
          createdAtPath: 'registered',
        },
      ],
      fieldMaps: {
        orders: {
          amount: { path: 'total', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'fulfillmentStatus' },
          relations: { customer: { path: 'customerId', target: 'customers' } },
        },
        paid_orders: {
          amount: { path: 'total', unit: 'major' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'paymentStatus', values: ['PAID'] },
          relations: {
            outcome: { path: 'id', target: 'orders' },
            customer: { path: 'customerId', target: 'customers' },
          },
        },
        customers: { label: { path: 'name' } },
      },
      statusMaps: {
        order: {
          AWAITING_PROCESSING: 'created',
          PROCESSING: 'committed',
          SHIPPED: 'committed',
          DELIVERED: 'completed',
          WILL_NOT_DELIVER: 'cancelled',
          RETURNED: 'refunded',
        },
      },
    }
  },
}

const iiko: ApiPreset = {
  id: 'iiko',
  name: 'iiko (iikoCloud)',
  category: 'sales',
  region: 'ru',
  method: 'api',
  account: ['organizationId'],
  docsUrl: 'https://api-ru.iiko.services/',
  reads: L(
    'Заказы доставки: сумма, статус, время создания.',
    'Delivery orders: total, status, creation time.',
  ),
  notes: L(
    'iikoCloud API отдаёт заказы доставки; продажи в зале доступны только через отчёты iikoServer.',
    'iikoCloud API returns delivery orders; dine-in sales are only in iikoServer reports.',
  ),
  fields: [
    secret(
      'apiLogin',
      'apiKey',
      L('API-логин', 'API login'),
      L(
        'iikoWeb → Настройки → Внешние системы (API-логины) → Добавить. AERA сама получает по нему временный токен.',
        'iikoWeb → Settings → External systems (API logins) → Add. AERA exchanges it for a short-lived token.',
      ),
    ),
    text(
      'organizationId',
      L('ID организации', 'Organization ID'),
      L(
        'UUID ресторана: iikoWeb → Организации, или метод /api/1/organizations.',
        'Restaurant UUID: iikoWeb → Organizations, or the /api/1/organizations method.',
      ),
      { pattern: UUID },
    ),
    currencyField(),
    timezoneField(),
  ],
  build: (v) => ({
    baseUrl: 'https://api-ru.iiko.services',
    auth: {
      kind: 'token_exchange',
      path: '/api/1/access_token',
      body: { apiLogin: '{{secret:apiKey}}' },
      fields: ['apiKey'],
      tokenPath: 'token',
      headerName: 'Authorization',
      template: 'Bearer {{access_token}}',
      ttlSeconds: 3_000,
    },
    timezone: v['timezone']!,
    resources: [
      {
        key: 'deliveries',
        entityType: 'order',
        path: '/api/1/deliveries/by_delivery_date_and_status',
        method: 'POST',
        body: {
          organizationIds: [v['organizationId']!],
          deliveryDateFrom: '{{since}}',
          deliveryDateTo: '{{now}}',
        },
        dateFormat: 'ymd_hms_ms',
        responseRoot: 'ordersByOrganizations[0].orders',
        pageSize: 200,
        idPath: 'id',
        createdAtPath: 'order.whenCreated',
      },
    ],
    fieldMaps: {
      deliveries: {
        amount: { path: 'order.sum', unit: 'major' },
        currency: { fixed: v['currency']! },
        status: { path: 'order.status' },
      },
    },
    statusMaps: {
      order: {
        Unconfirmed: 'created',
        WaitCooking: 'committed',
        ReadyForCooking: 'committed',
        CookingStarted: 'committed',
        CookingCompleted: 'committed',
        Waiting: 'committed',
        OnWay: 'committed',
        Delivered: 'completed',
        Closed: 'completed',
        Cancelled: 'cancelled',
      },
    },
  }),
}

const roistat: ApiPreset = {
  id: 'roistat',
  name: 'Roistat',
  category: 'analytics',
  region: 'ru',
  method: 'api',
  account: ['projectId'],
  docsUrl: 'https://help-ru.roistat.com/API/methods/',
  reads: L(
    'Сделки из CRM, собранные Roistat: выручка и статус (оплачена / отменена / в работе).',
    'CRM deals collected by Roistat: revenue and status (paid / cancelled / in progress).',
  ),
  fields: [
    text(
      'projectId',
      L('Номер проекта', 'Project number'),
      L('Настройки проекта → Номер проекта.', 'Project settings → Project number.'),
      { pattern: DIGITS },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L('Настройки профиля → API-ключ.', 'Profile settings → API key.'),
    ),
    currencyField(),
  ],
  build: (v) => ({
    baseUrl: 'https://cloud.roistat.com/api/v1',
    auth: { kind: 'api_key_header', headerName: 'Api-key' },
    resources: [
      {
        key: 'orders',
        entityType: 'order',
        path: '/project/integration/order/list',
        query: { project: v['projectId']! },
        method: 'POST',
        body: { limit: '{{limit}}', offset: '{{offset}}' },
        responseRoot: 'data',
        pagination: { kind: 'offset', in: 'body' },
        pageSize: 100,
        idPath: 'id',
        createdAtPath: 'creation_date',
        updatedAtPath: 'update_date',
      },
    ],
    fieldMaps: {
      orders: {
        amount: { path: 'revenue', unit: 'major' },
        currency: { fixed: v['currency']! },
        status: { path: 'status.type' },
      },
    },
    statusMaps: { order: { progress: 'qualified', paid: 'completed', canceled: 'cancelled' } },
  }),
}

const calltouch: ApiPreset = {
  id: 'calltouch',
  name: 'Calltouch',
  category: 'analytics',
  region: 'ru',
  method: 'api',
  account: ['siteId'],
  docsUrl: 'https://www.calltouch.ru/support/api-metod-vygruzki-zhurnala-zvonkov/',
  reads: L(
    'Журнал звонков как обращения: дата, успешность звонка.',
    'The call log as leads: call time and whether the call succeeded.',
  ),
  fields: [
    text(
      'siteId',
      L('ID сайта', 'Site ID'),
      L('Интеграции → API: «ID сайта».', 'Integrations → API: "Site ID".'),
      { pattern: DIGITS },
    ),
    secret(
      'token',
      'apiKey',
      L('Токен API (clientApiId)', 'API token (clientApiId)'),
      L('Интеграции → API: токен из 45 символов.', 'Integrations → API: the 45-character token.'),
    ),
    timezoneField(),
  ],
  build: (v) => ({
    baseUrl: 'https://api.calltouch.ru/calls-service/RestAPI',
    auth: { kind: 'query_param', paramName: 'clientApiId' },
    timezone: v['timezone']!,
    resources: [
      {
        key: 'calls',
        entityType: 'lead',
        path: `/${v['siteId']}/calls-diary/calls`,
        query: { dateTo: '{{now}}' },
        updatedSinceParam: 'dateFrom',
        dateFormat: 'dmy',
        responseRoot: 'records',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'limit', firstPage: 1 },
        pageSize: 200,
        idPath: 'callId',
        createdAtPath: 'date',
        timestampFormat: 'dmy',
      },
    ],
    fieldMaps: { calls: { status: { path: 'successful' } } },
    statusMaps: { lead: { true: 'qualified', false: 'lost' } },
  }),
}

const yandexMetrica: ApiPreset = {
  id: 'yandex_metrica',
  name: 'Яндекс Метрика',
  category: 'analytics',
  region: 'ru',
  method: 'api',
  account: ['counterId'],
  docsUrl: 'https://yandex.ru/dev/metrika/ru/stat/',
  reads: L(
    'Посещения, посетители и просмотры сайта по дням и источникам трафика. Покупки электронной коммерции — отдельно, если настроены.',
    'Site visits, visitors and page views by day and traffic source. E-commerce purchases separately when configured.',
  ),
  notes: L(
    'Для посещаемости электронная коммерция не нужна. Покупки Метрики не подтверждают оплату.',
    'E-commerce is not required for traffic analytics. Metrica purchases do not confirm payment.',
  ),
  fields: [
    text(
      'counterId',
      L('Номер счётчика', 'Counter ID'),
      L(
        'Список счётчиков Метрики, номер рядом с названием.',
        'Metrica counters list, the number next to the name.',
      ),
      { pattern: DIGITS },
    ),
    secret(
      'token',
      'token',
      L('OAuth-токен', 'OAuth token'),
      L(
        'Создайте приложение на oauth.yandex.ru с правом «Получение статистики» и получите отладочный токен. Проще — кнопка «Подключить через Яндекс», когда она доступна.',
        'Create an app at oauth.yandex.ru with the "Read statistics" permission and get a debug token. Simpler: the “Connect with Yandex” button when available.',
      ),
    ),
    currencyField(),
  ],
  oauth: { client: 'yandex_metrica', scheme: 'OAuth' },
  build: (v) => ({
    baseUrl: 'https://api-metrika.yandex.net/stat/v1',
    auth: {
      kind: 'header_template',
      headerName: 'Authorization',
      template: 'OAuth {{secret:token}}',
    },
    resources: [
      // Website analytics is the primary purpose of Metrica. Do not gate it on an
      // optional ecommerce implementation: even counters without purchases have visits.
      // A daily traffic-source row has a stable compound identity for reconciliation.
      {
        key: 'traffic_by_source',
        entityType: 'marketing_performance',
        path: '/data',
        query: {
          ids: v['counterId']!,
          metrics: 'ym:s:visits,ym:s:users,ym:s:pageviews',
          dimensions: 'ym:s:date,ym:s:lastTrafficSource',
          date2: 'today',
          accuracy: 'full',
        },
        updatedSinceParam: 'date1',
        dateFormat: 'date',
        maxLookbackDays: 365,
        responseRoot: 'data',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit', firstOffset: 1 },
        pageSize: 200,
        idPath: 'dimensions[0].name',
        // Source IDs are locale-independent; names change with lang/translation.
        idSuffixPaths: ['dimensions[1].id'],
        createdAtPath: 'dimensions[0].name',
      },
      {
        key: 'purchases',
        entityType: 'order',
        path: '/data',
        query: {
          ids: v['counterId']!,
          // Verified with the owner's consented counter via fixed-host read-only
          // report: this official metric returns HTTP 200; the failure came from
          // unbounded historical date1, not a missing revenue metric.
          metrics: 'ym:s:ecommerceRevenue',
          dimensions: 'ym:s:purchaseID,ym:s:date',
          date2: 'today',
          accuracy: 'full',
        },
        updatedSinceParam: 'date1',
        dateFormat: 'date',
        // Workspaces can have unlimited history; Metrica must never receive
        // an impossible ancient date1 when first-syncing a new counter.
        maxLookbackDays: 365,
        responseRoot: 'data',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit', firstOffset: 1 },
        pageSize: 200,
        idPath: 'dimensions[0].name',
        createdAtPath: 'dimensions[1].name',
      },
    ],
    fieldMaps: {
      traffic_by_source: {
        sessions: { path: 'metrics[0]' },
        activeUsers: { path: 'metrics[1]' },
        views: { path: 'metrics[2]' },
        campaignName: { path: 'dimensions[1].name' },
        adAccountId: { fixed: v['counterId']! },
        utm: { source: { path: 'dimensions[1].id' } },
      },
      purchases: {
        amount: { path: 'metrics[0]', unit: 'major' },
        currency: { fixed: v['currency']! },
      },
    },
  }),
}

const yandexMarket: ApiPreset = {
  id: 'yandex_market',
  name: 'Яндекс Маркет',
  category: 'marketplace',
  region: 'ru',
  method: 'api',
  account: ['businessId'],
  docsUrl: 'https://yandex.ru/dev/market/partner-api/doc/ru/reference/orders/getBusinessOrders',
  reads: L(
    'Заказы кабинета: сумма к оплате покупателем, статус, даты.',
    'Business account orders: buyer payment total, status, dates.',
  ),
  notes: L(
    'API отдаёт изменения не более чем за 30 дней.',
    'The API returns changes for at most 30 days.',
  ),
  fields: [
    text(
      'businessId',
      L('ID кабинета', 'Business ID'),
      L(
        'Кабинет продавца → Настройки → «ID кабинета».',
        'Seller account → Settings → "Business ID".',
      ),
      { pattern: DIGITS },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'Настройки → API и модули → Создать токен с доступом «Получение информации о заказах» (только чтение).',
        'Settings → API and modules → Create a token with "Order information" (read-only) access.',
      ),
    ),
  ],
  build: (v) => ({
    baseUrl: 'https://api.partner.market.yandex.ru',
    auth: { kind: 'api_key_header', headerName: 'Api-Key' },
    resources: [
      {
        key: 'orders',
        entityType: 'order',
        path: `/v1/businesses/${v['businessId']}/orders`,
        method: 'POST',
        body: { dates: { updateDateFrom: '{{since}}', updateDateTo: '{{now}}' } },
        responseRoot: 'orders',
        pagination: {
          kind: 'cursor',
          cursorParam: 'page_token',
          nextCursorPath: 'paging.nextPageToken',
          sizeParam: 'limit',
        },
        pageSize: 50,
        idPath: 'orderId',
        createdAtPath: 'creationDate',
        updatedAtPath: 'updateDate',
        maxLookbackDays: 30,
      },
    ],
    fieldMaps: {
      orders: {
        // Market reports the currency as "RUR"; amounts are roubles.
        amount: { path: 'prices.payment.value', unit: 'major' },
        currency: { fixed: 'RUB' },
        status: { path: 'status' },
      },
    },
    statusMaps: {
      order: {
        UNPAID: 'created',
        PROCESSING: 'committed',
        DELIVERY: 'committed',
        PICKUP: 'committed',
        DELIVERED: 'completed',
        CANCELLED: 'cancelled',
      },
    },
  }),
}

const uis: ApiPreset = {
  id: 'uis',
  name: 'UIS',
  category: 'analytics',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://www.uiscom.ru/academiya/spravochnyj-centr/dokumentatsiya-api/data_api/',
  reads: L(
    'Отчёт по звонкам как обращения: время звонка, потерян ли звонок.',
    'The calls report as leads: call time and whether the call was lost.',
  ),
  notes: L(
    'UIS Data API отдаёт не больше 3 месяцев за запрос.',
    'UIS Data API returns at most 3 months per request.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Постоянный токен Data API', 'Data API permanent token'),
      L(
        'Личный кабинет → Сервисы → API → Ключи API → Добавить ключ с правом на чтение отчётов.',
        'Account → Services → API → API keys → Add a key with report read access.',
      ),
    ),
    timezoneField(),
  ],
  build: (v) => ({
    baseUrl: 'https://dataapi.uiscom.ru',
    auth: { kind: 'body_template', fields: ['token'] },
    timezone: v['timezone']!,
    resources: [
      {
        key: 'calls',
        entityType: 'lead',
        path: '/v2.0',
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 'aera',
          method: 'get.calls_report',
          params: {
            access_token: '{{secret:token}}',
            date_from: '{{since}}',
            date_till: '{{now}}',
            limit: '{{limit}}',
            offset: '{{offset}}',
            fields: ['id', 'start_time', 'is_lost', 'communication_id'],
          },
        },
        dateFormat: 'ymd_hms',
        maxLookbackDays: 90,
        responseRoot: 'result.data',
        pagination: { kind: 'offset', in: 'body' },
        pageSize: 200,
        idPath: 'id',
        createdAtPath: 'start_time',
      },
    ],
    fieldMaps: { calls: { status: { path: 'is_lost' } } },
    statusMaps: { lead: { false: 'qualified', true: 'lost' } },
  }),
}

// ---------------------------------------------------------------------------------------------
// Ad cabinets (ADR-018): spend per day × campaign, auxiliary sources that take no business slot.

const yandexDirect: ApiPreset = {
  id: 'yandex-direct',
  name: 'Яндекс Директ',
  category: 'advertising',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://yandex.ru/dev/direct/doc/ru/spec',
  reads: L(
    'Расходы, показы и клики по каждой кампании за каждый день (сервис Reports, отчёт CAMPAIGN_PERFORMANCE_REPORT).',
    'Cost, impressions and clicks per campaign per day (Reports service, CAMPAIGN_PERFORMANCE_REPORT).',
  ),
  notes: L(
    'Суммы — в валюте аккаунта, с НДС. Если Директ готовит отчёт в офлайн-режиме, AERA повторит запрос через указанное Директом время. Перечитываются последние 7 дней: Директ уточняет недавнюю статистику.',
    'Amounts are in the account currency, VAT included. When Direct builds the report offline, AERA asks again after the delay Direct names. The last 7 days are re-read because Direct restates recent statistics.',
  ),
  fields: [
    text(
      'clientLogin',
      L('Логин клиента (для агентств)', 'Client login (agencies)'),
      L(
        'Только для агентского аккаунта: логин клиента в Директе. Обычному рекламодателю оставьте пустым.',
        'Agency accounts only: the client login in Direct. Leave empty for a direct advertiser.',
      ),
      { optional: true, pattern: /^[A-Za-z0-9._-]{1,64}$/ },
    ),
    currencyField(),
    utmCampaignField(),
    ...adChannelFields(),
    secret(
      'token',
      'token',
      L('OAuth-токен Яндекса', 'Yandex OAuth token'),
      L(
        'Токен пользователя Директа из вашего приложения Яндекс ID с доступом к API Директа. Проще — кнопка «Подключить через Яндекс», когда она доступна.',
        'A Direct user token from your Yandex ID app with Direct API access. Simpler: the "Connect with Yandex" button when available.',
      ),
    ),
  ],
  oauth: { client: 'yandex-direct' },
  build: (v) => ({
    baseUrl: 'https://api.direct.yandex.com/json/v501',
    auth: { kind: 'bearer' },
    staticHeaders: {
      'Accept-Language': 'ru',
      processingMode: 'auto',
      returnMoneyInMicros: 'false',
      skipReportHeader: 'true',
      skipReportSummary: 'true',
      ...(v['clientLogin'] ? { 'Client-Login': v['clientLogin'] } : {}),
    },
    resources: [
      {
        key: 'campaign_days',
        entityType: 'marketing_performance',
        path: '/reports',
        method: 'POST',
        body: {
          params: {
            SelectionCriteria: { DateFrom: '{{since}}', DateTo: '{{now}}' },
            FieldNames: ['Date', 'CampaignId', 'CampaignName', 'Impressions', 'Clicks', 'Cost'],
            ReportName: 'AERA {{since}} {{now}}',
            ReportType: 'CAMPAIGN_PERFORMANCE_REPORT',
            DateRangeType: 'CUSTOM_DATE',
            Format: 'TSV',
            IncludeVAT: 'YES',
          },
        },
        dateFormat: 'date',
        maxLookbackDays: 365,
        responseFormat: 'tsv',
        retryOn: { statuses: [201, 202], header: 'retryIn' },
        idPath: 'Date',
        idSuffixPaths: ['CampaignId'],
        createdAtPath: 'Date',
      },
    ],
    fieldMaps: {
      campaign_days: {
        amount: { path: 'Cost', unit: 'major' },
        currency: { fixed: v['currency']! },
        campaignId: { path: 'CampaignId' },
        campaignName: { path: 'CampaignName' },
        impressions: { path: 'Impressions' },
        clicks: { path: 'Clicks' },
        ...(v['clientLogin'] ? { adAccountId: { fixed: v['clientLogin'] } } : {}),
        ...adUtmMap(v, 'CampaignId'),
      },
    },
  }),
}

const vkAds: ApiPreset = {
  id: 'vk-ads',
  name: 'VK Реклама',
  category: 'advertising',
  region: 'ru',
  method: 'api',
  docsUrl: 'https://ads.vk.ru/en/doc/api/info/Statistics',
  reads: L(
    'Расходы (списания), показы и клики по каждой кампании за каждый день. Кабинеты myTarget работают на той же платформе.',
    'Spend (write-offs), impressions and clicks per campaign per day. myTarget accounts run on the same platform.',
  ),
  notes: L(
    'Только через OAuth: ключи API выдаются приложениям, а у одного приложения не больше 5 токенов на кабинет, поэтому вставлять ключ вручную нельзя. Статистика по дням доступна за последние 365 дней; названия кампаний API статистики не отдаёт (в отчёте — ID).',
    'OAuth only: API keys are issued to applications, with at most 5 tokens per account and app, so a key cannot be pasted. Daily statistics cover the last 365 days; the statistics API returns campaign IDs, not names.',
  ),
  fields: [currencyField(), utmCampaignField(), ...adChannelFields()],
  oauth: { client: 'vk-ads' },
  build: (v) => ({
    baseUrl: 'https://ads.vk.com/api/v3',
    auth: { kind: 'oauth2', client: 'vk-ads' },
    resources: [
      {
        key: 'campaign_days',
        entityType: 'marketing_performance',
        path: '/statistics/campaigns/day.json',
        query: { date_to: '{{now}}', fields: 'base' },
        updatedSinceParam: 'date_from',
        dateFormat: 'date',
        window: 'daily',
        maxLookbackDays: 365,
        responseRoot: 'items',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
        pageSize: 200,
        idPath: 'id',
        idSuffixPaths: ['_day'],
        createdAtPath: '_day',
      },
    ],
    fieldMaps: {
      campaign_days: {
        amount: { path: 'total.base.spent', unit: 'major' },
        currency: { fixed: v['currency']! },
        campaignId: { path: 'id' },
        impressions: { path: 'total.base.shows' },
        clicks: { path: 'total.base.clicks' },
        // `user_id` in the statistics response is the ad account the campaign belongs to.
        adAccountId: { path: 'user_id' },
        ...adUtmMap(v, 'id'),
      },
    },
  }),
}

export const RU_PRESETS: Preset[] = [
  amocrm,
  bitrix24,
  retailcrm,
  onec,
  moysklad,
  yclients,
  sqns,
  renovatio,
  salesap,
  moyklass,
  planfix,
  insales,
  ozon,
  wildberries,
  yookassa,
  cloudpayments,
  tbank,
  ecwid,
  iiko,
  roistat,
  calltouch,
  yandexMetrica,
  yandexMarket,
  uis,
  yandexDirect,
  vkAds,
]
