import {
  ACCOUNT,
  BASE_URL,
  currencyField,
  DIGITS,
  hostOf,
  L,
  secret,
  SUBDOMAIN,
  text,
  timezoneField,
  trimUrl,
  utmCampaignField,
  adChannelFields,
  adUtmMap,
} from './compile'
import { intercomApiOrigin } from './intercom-oauth'
import type { ApiPreset, Preset } from './types'

/**
 * International systems with token-based APIs. Each `build` follows the cited public reference
 * and returns plain configuration for the provider-neutral REST connector.
 */

const hubspot: ApiPreset = {
  id: 'hubspot',
  name: 'HubSpot',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl:
    'https://developers.hubspot.com/docs/api-reference/crm-deals-v3/basic/get-crm-v3-objects-0-3',
  reads: L('Сделки (сумма, этап) и контакты CRM.', 'CRM deals (amount, stage) and contacts.'),
  fields: [
    secret(
      'token',
      'token',
      L('Токен приватного приложения', 'Private app access token'),
      L(
        'Settings → Integrations → Private apps → Create, права crm.objects.deals.read и crm.objects.contacts.read → Access token. Проще — кнопка «Подключить через HubSpot», когда она доступна.',
        'Settings → Integrations → Private apps → Create with crm.objects.deals.read and crm.objects.contacts.read → Access token. Simpler: the “Connect with HubSpot” button when available.',
      ),
    ),
    currencyField('USD'),
  ],
  oauth: { client: 'hubspot' },
  build: (v) => {
    const list = (key: string, entityType: string, object: string, properties: string) => ({
      key,
      entityType,
      path: `/crm/v3/objects/${object}`,
      query: { properties, archived: 'false' },
      responseRoot: 'results',
      pagination: {
        kind: 'cursor',
        cursorParam: 'after',
        nextCursorPath: 'paging.next.after',
        sizeParam: 'limit',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'createdAt',
      updatedAtPath: 'updatedAt',
    })
    return {
      baseUrl: 'https://api.hubapi.com',
      auth: { kind: 'bearer' },
      resources: [
        list('deals', 'opportunity', 'deals', 'dealname,amount,dealstage,pipeline'),
        list('contacts', 'customer', 'contacts', 'firstname,lastname'),
      ],
      fieldMaps: {
        deals: {
          label: { path: 'properties.dealname' },
          amount: { path: 'properties.amount', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'properties.dealstage' },
        },
        contacts: { label: { path: 'properties.firstname' } },
      },
      statusMaps: { opportunity: { closedwon: 'completed', closedlost: 'lost' } },
    }
  },
}

const pipedrive: ApiPreset = {
  id: 'pipedrive',
  name: 'Pipedrive',
  category: 'crm',
  region: 'global',
  method: 'api',
  account: ['company'],
  docsUrl: 'https://developers.pipedrive.com/docs/api/v1/Deals#getDeals',
  // pipedrive.readme.io/docs/how-to-find-the-api-token links this page.
  keyUrl: 'https://app.pipedrive.com/settings/api',
  keySteps: L(
    'Personal preferences → API: Your personal API token.',
    'Personal preferences → API: Your personal API token.',
  ),
  reads: L(
    'Сделки (сумма, валюта, статус) и персоны.',
    'Deals (value, currency, status) and persons.',
  ),
  fields: [
    text(
      'company',
      L('Домен компании', 'Company domain'),
      L('Часть адреса до .pipedrive.com.', 'The part of the address before .pipedrive.com.'),
      { pattern: SUBDOMAIN, placeholder: 'acme' },
    ),
    secret(
      'apiToken',
      'apiKey',
      L('Персональный API-токен', 'Personal API token'),
      L(
        'Аватар → Personal preferences → API → Your personal API token. Проще — кнопка «Подключить через Pipedrive», когда она доступна.',
        'Avatar → Personal preferences → API → Your personal API token. Simpler: the “Connect with Pipedrive” button when available.',
      ),
    ),
  ],
  oauth: {
    client: 'pipedrive',
    // The token endpoint returns the authorized company's domain; no customer-entered
    // domain is needed for OAuth. Manual API-token connections retain their company field.
    tokenResponse: {
      originSubdomains: { company: { path: 'api_domain', domain: 'pipedrive.com' } },
    },
  },
  build: (v) => {
    const list = (key: string, entityType: string, path: string) => ({
      key,
      entityType,
      path,
      responseRoot: 'data',
      pagination: {
        kind: 'cursor',
        cursorParam: 'cursor',
        nextCursorPath: 'additional_data.next_cursor',
        sizeParam: 'limit',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'add_time',
      updatedAtPath: 'update_time',
      updatedSinceParam: 'updated_since',
    })
    return {
      baseUrl: `https://${v['company']}.pipedrive.com/api/v2`,
      auth: { kind: 'api_key_header', headerName: 'x-api-token' },
      resources: [list('deals', 'opportunity', '/deals'), list('persons', 'customer', '/persons')],
      fieldMaps: {
        deals: {
          label: { path: 'title' },
          amount: { path: 'value', unit: 'major' },
          currency: { path: 'currency' },
          status: { path: 'status' },
          relations: { customer: { path: 'person_id', target: 'persons' } },
        },
        persons: { label: { path: 'name' } },
      },
      statusMaps: { opportunity: { open: 'qualified', won: 'completed', lost: 'lost' } },
    }
  },
}

const freshsales: ApiPreset = {
  id: 'freshsales',
  name: 'Freshsales',
  category: 'crm',
  region: 'global',
  method: 'api',
  account: ['domain'],
  docsUrl: 'https://developers.freshworks.com/crm/api/#list_all_deals',
  reads: L(
    'Сделки из выбранного представления: сумма и этап.',
    'Deals of a chosen view: amount and stage.',
  ),
  fields: [
    text(
      'domain',
      L('Адрес аккаунта', 'Account domain'),
      L('Например, acme.myfreshworks.com.', 'For example acme.myfreshworks.com.'),
      { pattern: ACCOUNT, placeholder: 'acme.myfreshworks.com' },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'Profile settings → API settings → Your API key.',
        'Profile settings → API settings → Your API key.',
      ),
    ),
    text(
      'viewId',
      L('ID представления сделок', 'Deals view ID'),
      L(
        'Откройте список сделок «All deals»: число в адресе …/deals/view/123.',
        'Open the "All deals" list: the number in …/deals/view/123.',
      ),
      { pattern: DIGITS },
    ),
    currencyField('USD'),
  ],
  build: (v) => ({
    baseUrl: `https://${hostOf(v['domain'], 'myfreshworks.com')}/crm/sales/api`,
    auth: {
      kind: 'header_template',
      headerName: 'Authorization',
      template: 'Token token={{secret:apiKey}}',
    },
    resources: [
      {
        key: 'deals',
        entityType: 'opportunity',
        path: `/deals/view/${v['viewId']}`,
        responseRoot: 'deals',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
        pageSize: 100,
        idPath: 'id',
        createdAtPath: 'created_at',
        updatedAtPath: 'updated_at',
      },
    ],
    fieldMaps: {
      deals: {
        amount: { path: 'amount', unit: 'major' },
        currency: { fixed: v['currency']! },
        status: { path: 'deal_stage_id' },
      },
    },
  }),
}

const MONDAY_QUERY =
  'query ($board: [ID!], $cursor: String, $limit: Int!, $value: [String!], $stage: [String!]) ' +
  '{ boards(ids: $board) { items_page(limit: $limit, cursor: $cursor) { cursor items ' +
  '{ id name created_at updated_at value: column_values(ids: $value) { text } ' +
  'stage: column_values(ids: $stage) { text } } } } }'

const monday: ApiPreset = {
  id: 'monday_crm',
  name: 'monday CRM',
  category: 'crm',
  region: 'global',
  method: 'api',
  account: ['boardId'],
  docsUrl: 'https://developer.monday.com/api-reference/reference/items-page',
  reads: L(
    'Сделки доски: сумма из колонки «Deal value» и этап из колонки «Deal stage».',
    'Board deals: value from the "Deal value" column and stage from the "Deal stage" column.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Персональный API-токен', 'Personal API token'),
      L(
        'Аватар → Developers → My access tokens → Show.',
        'Avatar → Developers → My access tokens → Show.',
      ),
    ),
    text(
      'boardId',
      L('ID доски сделок', 'Deals board ID'),
      L(
        'Число в адресе доски: …/boards/1234567890.',
        'The number in the board URL: …/boards/1234567890.',
      ),
      { pattern: DIGITS },
    ),
    text(
      'valueColumn',
      L('ID колонки суммы', 'Value column ID'),
      L(
        'Меню колонки → «Скопировать ID колонки». В шаблоне CRM — deal_value.',
        'Column menu → "Copy column ID". In the CRM template it is deal_value.',
      ),
      { default: 'deal_value', pattern: /^[a-z0-9_]{1,64}$/ },
    ),
    text(
      'stageColumn',
      L('ID колонки этапа', 'Stage column ID'),
      L('Так же; в шаблоне CRM — deal_stage.', 'Same; in the CRM template it is deal_stage.'),
      { default: 'deal_stage', pattern: /^[a-z0-9_]{1,64}$/ },
    ),
    currencyField('USD'),
  ],
  build: (v) => ({
    baseUrl: 'https://api.monday.com',
    auth: { kind: 'header_template', headerName: 'Authorization', template: '{{secret:token}}' },
    staticHeaders: { 'API-Version': '2025-04' },
    resources: [
      {
        key: 'deals',
        entityType: 'opportunity',
        path: '/v2',
        method: 'POST',
        body: {
          query: MONDAY_QUERY,
          variables: {
            board: [v['boardId']!],
            cursor: '{{cursor}}',
            limit: '{{limit}}',
            value: [v['valueColumn']!],
            stage: [v['stageColumn']!],
          },
        },
        responseRoot: 'data.boards[0].items_page.items',
        pagination: {
          kind: 'cursor',
          nextCursorPath: 'data.boards[0].items_page.cursor',
          in: 'body',
        },
        pageSize: 100,
        idPath: 'id',
        createdAtPath: 'created_at',
        updatedAtPath: 'updated_at',
      },
    ],
    fieldMaps: {
      deals: {
        amount: { path: 'value[0].text', unit: 'major' },
        currency: { fixed: v['currency']! },
        status: { path: 'stage[0].text' },
      },
    },
    statusMaps: { opportunity: { Won: 'completed', Lost: 'lost' } },
  }),
}

const close: ApiPreset = {
  id: 'close',
  name: 'Close',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developer.close.com/resources/opportunities/',
  reads: L(
    'Возможности (сумма, статус) и лиды-компании.',
    'Opportunities (value, status) and leads (companies).',
  ),
  fields: [
    secret(
      'apiKey',
      'username',
      L('API-ключ', 'API key'),
      L(
        'Settings → Developer → API Keys → New API Key.',
        'Settings → Developer → API Keys → New API Key.',
      ),
    ),
  ],
  build: () => {
    const list = (key: string, entityType: string, path: string) => ({
      key,
      entityType,
      path,
      responseRoot: 'data',
      pagination: { kind: 'offset', offsetParam: '_skip', limitParam: '_limit' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'date_created',
      updatedAtPath: 'date_updated',
    })
    return {
      baseUrl: 'https://api.close.com/api/v1',
      // The key is the Basic-auth user name with an empty password.
      auth: { kind: 'basic', passwordOptional: true },
      resources: [
        list('opportunities', 'opportunity', '/opportunity/'),
        list('leads', 'customer', '/lead/'),
      ],
      fieldMaps: {
        opportunities: {
          amount: { path: 'value', unit: 'minor' },
          currency: { path: 'value_currency' },
          status: { path: 'status_type' },
          relations: { customer: { path: 'lead_id', target: 'leads' } },
        },
        leads: { label: { path: 'display_name' } },
      },
      statusMaps: { opportunity: { active: 'qualified', won: 'completed', lost: 'lost' } },
    }
  },
}

const copper: ApiPreset = {
  id: 'copper',
  name: 'Copper',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developer.copper.com/opportunities/list-opportunities-search.html',
  reads: L(
    'Возможности (сумма, статус) и компании.',
    'Opportunities (value, status) and companies.',
  ),
  fields: [
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'Settings → Integrations → API Keys → Generate API Key.',
        'Settings → Integrations → API Keys → Generate API Key.',
      ),
    ),
    text(
      'email',
      L('E-mail владельца ключа', 'Key owner e-mail'),
      L('E-mail пользователя, который создал ключ.', 'E-mail of the user who generated the key.'),
      { pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ },
    ),
    currencyField('USD'),
  ],
  build: (v) => {
    const search = (key: string, entityType: string, path: string, sort: boolean) => ({
      key,
      entityType,
      path,
      method: 'POST',
      body: {
        page_size: '{{limit}}',
        page_number: '{{page}}',
        ...(sort ? { sort_by: 'date_modified', sort_direction: 'asc' } : {}),
      },
      pagination: { kind: 'page', firstPage: 1, in: 'body' },
      pageSize: 200,
      idPath: 'id',
      createdAtPath: 'date_created',
      updatedAtPath: 'date_modified',
    })
    return {
      baseUrl: 'https://api.copper.com/developer_api/v1',
      auth: { kind: 'api_key_header', headerName: 'X-PW-AccessToken' },
      staticHeaders: { 'X-PW-Application': 'developer_api', 'X-PW-UserEmail': v['email']! },
      resources: [
        search('opportunities', 'opportunity', '/opportunities/search', true),
        search('companies', 'customer', '/companies/search', false),
      ],
      fieldMaps: {
        opportunities: {
          label: { path: 'name' },
          amount: { path: 'monetary_value', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'status' },
          relations: { customer: { path: 'company_id', target: 'companies' } },
        },
        companies: { label: { path: 'name' } },
      },
      statusMaps: {
        opportunity: { Open: 'qualified', Won: 'completed', Lost: 'lost', Abandoned: 'cancelled' },
      },
    }
  },
}

const keap: ApiPreset = {
  id: 'keap',
  name: 'Keap',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developer.infusionsoft.com/docs/rest/#tag/Orders/operation/listOrdersUsingGET',
  reads: L(
    'Заказы (оплаченные — как подтверждённые платежи), сделки и контакты.',
    'Orders (paid ones as confirmed payments), opportunities and contacts.',
  ),
  fields: [
    secret(
      'apiKey',
      'apiKey',
      L('Personal Access Token', 'Personal Access Token'),
      L(
        'Settings → API → Personal Access Tokens → New token. Проще — кнопка «Подключить через Keap», когда она доступна.',
        'Settings → API → Personal Access Tokens → New token. Simpler: the “Connect with Keap” button when available.',
      ),
    ),
    currencyField('USD'),
  ],
  oauth: { client: 'keap' },
  build: (v) => {
    const list = (
      key: string,
      entityType: string,
      path: string,
      root: string,
      updated?: string,
    ) => ({
      key,
      entityType,
      path,
      responseRoot: root,
      pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: root === 'orders' ? 'creation_date' : 'date_created',
      ...(updated ? { updatedAtPath: updated } : {}),
    })
    return {
      baseUrl: 'https://api.infusionsoft.com/crm/rest/v1',
      auth: { kind: 'api_key_header', headerName: 'X-Keap-API-Key' },
      resources: [
        list('orders', 'order', '/orders', 'orders'),
        {
          ...list('paid_orders', 'payment', '/orders', 'orders'),
          recordFilter: { path: 'status', values: ['PAID'] },
        },
        list('opportunities', 'opportunity', '/opportunities', 'opportunities', 'last_updated'),
        list('contacts', 'customer', '/contacts', 'contacts', 'last_updated'),
      ],
      fieldMaps: {
        orders: {
          label: { path: 'title' },
          amount: { path: 'total', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'status' },
          relations: { customer: { path: 'contact.id', target: 'contacts' } },
        },
        paid_orders: {
          amount: { path: 'total', unit: 'major' },
          currency: { fixed: v['currency']! },
          confirmed: { path: 'status', values: ['PAID'] },
          relations: { outcome: { path: 'id', target: 'orders' } },
        },
        opportunities: {
          label: { path: 'opportunity_title' },
          status: { path: 'stage.name' },
          relations: { customer: { path: 'contact.id', target: 'contacts' } },
        },
        contacts: { label: { path: 'given_name' } },
      },
      statusMaps: { order: { UNPAID: 'created', PAID: 'completed', REFUNDED: 'refunded' } },
    }
  },
}

const zendeskSell: ApiPreset = {
  id: 'zendesk_sell',
  name: 'Zendesk Sell',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developer.zendesk.com/api-reference/sales-crm/resources/deals/',
  reads: L(
    'Сделки (сумма, валюта, этап) и контакты.',
    'Deals (value, currency, stage) and contacts.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Персональный токен доступа', 'Personal access token'),
      L(
        'Settings → Integrations → OAuth → Access Tokens → Add Access Token (Read). Проще — кнопка «Подключить через Zendesk», когда она доступна.',
        'Settings → Integrations → OAuth → Access Tokens → Add Access Token (Read). Simpler: the “Connect with Zendesk” button when available.',
      ),
    ),
  ],
  oauth: { client: 'zendesk_sell' },
  build: () => {
    const list = (key: string, entityType: string, path: string) => ({
      key,
      entityType,
      path,
      responseRoot: 'items',
      pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
      pageSize: 100,
      idPath: 'data.id',
      createdAtPath: 'data.created_at',
      updatedAtPath: 'data.updated_at',
    })
    return {
      baseUrl: 'https://api.getbase.com/v2',
      auth: { kind: 'bearer' },
      resources: [
        list('deals', 'opportunity', '/deals'),
        list('contacts', 'customer', '/contacts'),
      ],
      fieldMaps: {
        deals: {
          label: { path: 'data.name' },
          amount: { path: 'data.value', unit: 'major' },
          currency: { path: 'data.currency' },
          status: { path: 'data.stage_id' },
          relations: { customer: { path: 'data.contact_id', target: 'contacts' } },
        },
        contacts: { label: { path: 'data.name' } },
      },
    }
  },
}

const odoo: ApiPreset = {
  id: 'odoo',
  name: 'Odoo',
  category: 'accounting',
  region: 'global',
  method: 'api',
  account: ['baseUrl', 'database'],
  docsUrl: 'https://www.odoo.com/documentation/18.0/developer/reference/external_api.html',
  reads: L(
    'Заказы продаж (сумма, валюта, статус), проведённые входящие платежи и клиентов.',
    'Sales orders (total, currency, state), posted inbound payments and customers.',
  ),
  fields: [
    text(
      'baseUrl',
      L('Адрес Odoo', 'Odoo URL'),
      L('Например, https://acme.odoo.com.', 'For example https://acme.odoo.com.'),
      { pattern: BASE_URL, placeholder: 'https://acme.odoo.com' },
    ),
    text(
      'database',
      L('База данных', 'Database'),
      L(
        'Имя базы (на odoo.com совпадает с поддоменом).',
        'Database name (on odoo.com it equals the subdomain).',
      ),
      { pattern: /^[A-Za-z0-9_.-]{1,64}$/ },
    ),
    text(
      'uid',
      L('ID пользователя', 'User ID'),
      L(
        'Настройки → Пользователи → откройте пользователя: число id в адресе.',
        'Settings → Users → open the user: the id number in the URL.',
      ),
      { pattern: DIGITS },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L(
        'Мой профиль → Безопасность аккаунта → Новый API-ключ (для пользователя только с правами чтения).',
        'My profile → Account security → New API key (for a read-only user).',
      ),
    ),
  ],
  build: (v) => {
    const searchRead = (
      key: string,
      entityType: string,
      model: string,
      domain: unknown[],
      fields: string[],
      created: string,
    ) => ({
      key,
      entityType,
      path: '/jsonrpc',
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        method: 'call',
        params: {
          service: 'object',
          method: 'execute_kw',
          args: [
            v['database']!,
            Number(v['uid']),
            '{{secret:apiKey}}',
            model,
            'search_read',
            [domain],
            { fields, limit: '{{limit}}', offset: '{{offset}}', order: 'id asc' },
          ],
        },
      },
      responseRoot: 'result',
      pagination: { kind: 'offset', in: 'body' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: created,
      updatedAtPath: 'write_date',
    })
    return {
      baseUrl: trimUrl(v['baseUrl']),
      auth: { kind: 'body_template', fields: ['apiKey'] },
      resources: [
        searchRead(
          'sale_orders',
          'order',
          'sale.order',
          [],
          [
            'name',
            'amount_total',
            'currency_id',
            'state',
            'date_order',
            'write_date',
            'partner_id',
          ],
          'date_order',
        ),
        searchRead(
          'payments',
          'payment',
          'account.payment',
          [['payment_type', '=', 'inbound']],
          ['amount', 'currency_id', 'state', 'date', 'write_date', 'partner_id'],
          'date',
        ),
        searchRead(
          'customers',
          'customer',
          'res.partner',
          [['customer_rank', '>', 0]],
          ['name', 'create_date', 'write_date'],
          'create_date',
        ),
      ],
      fieldMaps: {
        sale_orders: {
          label: { path: 'name' },
          amount: { path: 'amount_total', unit: 'major' },
          currency: { path: 'currency_id[1]' },
          status: { path: 'state' },
          relations: { customer: { path: 'partner_id[0]', target: 'customers' } },
        },
        payments: {
          amount: { path: 'amount', unit: 'major' },
          currency: { path: 'currency_id[1]' },
          confirmed: { path: 'state', values: ['posted', 'paid'] },
          relations: { customer: { path: 'partner_id[0]', target: 'customers' } },
        },
        customers: { label: { path: 'name' } },
      },
      statusMaps: {
        order: {
          draft: 'created',
          sent: 'qualified',
          sale: 'committed',
          done: 'completed',
          cancel: 'cancelled',
        },
      },
    }
  },
}

const kommo: ApiPreset = {
  id: 'kommo',
  name: 'Kommo',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developers.kommo.com/reference/leads-list',
  reads: L(
    'Сделки (бюджет, статус, контакт) и контакты.',
    'Leads/deals (budget, status, contact) and contacts.',
  ),
  fields: [
    text(
      'subdomain',
      L('Поддомен аккаунта', 'Account subdomain'),
      L('Часть адреса до .kommo.com.', 'The part of the address before .kommo.com.'),
      { pattern: SUBDOMAIN, placeholder: 'acme' },
    ),
    secret(
      'token',
      'token',
      L('Долгосрочный токен', 'Long-lived token'),
      L(
        'Settings → Integrations → Create integration (private) → Keys and scopes → Long-lived token. Проще — кнопка «Подключить через Kommo», когда она доступна.',
        'Settings → Integrations → Create integration (private) → Keys and scopes → Long-lived token. Simpler: the “Connect with Kommo” button when available.',
      ),
    ),
    currencyField('USD'),
  ],
  // The consent and token exchange run on the amoCRM connector (see the API's Kommo route).
  oauth: { client: 'kommo' },
  build: (v) => {
    const list = (key: string, entityType: string, path: string, root: string, extra = {}) => ({
      key,
      entityType,
      path,
      query: extra,
      responseRoot: root,
      pagination: { kind: 'page', pageParam: 'page', sizeParam: 'limit', firstPage: 1 },
      pageSize: 200,
      idPath: 'id',
      createdAtPath: 'created_at',
      updatedAtPath: 'updated_at',
      updatedSinceParam: 'filter[updated_at][from]',
      dateFormat: 'unix',
    })
    return {
      baseUrl: `https://${v['subdomain']}.kommo.com/api/v4`,
      auth: { kind: 'bearer' },
      resources: [
        list('leads', 'opportunity', '/leads', '_embedded.leads', { with: 'contacts' }),
        list('contacts', 'customer', '/contacts', '_embedded.contacts'),
      ],
      fieldMaps: {
        leads: {
          amount: { path: 'price', unit: 'major' },
          currency: { fixed: v['currency']! },
          status: { path: 'status_id' },
          relations: { customer: { path: '_embedded.contacts[0].id', target: 'contacts' } },
        },
        contacts: { label: { path: 'name' } },
      },
      // 142 and 143 are the fixed "won" and "lost" statuses of every pipeline.
      statusMaps: { opportunity: { '142': 'completed', '143': 'lost' } },
    }
  },
}

const SHOPIFY_ORDERS =
  'query ($first: Int!, $after: String, $q: String) { orders(first: $first, after: $after, ' +
  'query: $q, sortKey: UPDATED_AT) { pageInfo { hasNextPage endCursor } nodes { id name ' +
  'createdAt updatedAt displayFinancialStatus displayFulfillmentStatus ' +
  'totalPriceSet { shopMoney { amount currencyCode } } customer { id } } } }'
const SHOPIFY_CUSTOMERS =
  'query ($first: Int!, $after: String) { customers(first: $first, after: $after) ' +
  '{ pageInfo { hasNextPage endCursor } nodes { id displayName createdAt updatedAt } } }'

const shopify: ApiPreset = {
  id: 'shopify',
  name: 'Shopify',
  category: 'ecommerce',
  region: 'global',
  method: 'api',
  account: ['shop'],
  docsUrl: 'https://shopify.dev/docs/api/admin-graphql/latest/queries/orders',
  reads: L(
    'Заказы (сумма, статус выполнения), оплаченные заказы как платежи и покупателей.',
    'Orders (total, fulfilment status), paid orders as payments, and customers.',
  ),
  fields: [
    text(
      'shop',
      L('Адрес магазина', 'Shop domain'),
      L('Например, acme.myshopify.com.', 'For example acme.myshopify.com.'),
      { pattern: ACCOUNT, placeholder: 'acme.myshopify.com' },
    ),
    secret(
      'token',
      'apiKey',
      L('Admin API access token', 'Admin API access token'),
      L(
        'Settings → Apps → Develop apps → Create an app, scopes read_orders и read_customers → Install → Admin API access token.',
        'Settings → Apps → Develop apps → Create an app with read_orders and read_customers → Install → Admin API access token.',
      ),
    ),
  ],
  // Standalone server-side OAuth: only the scopes used by this read-only data model.
  // Existing store-issued Admin API token remains supported without changing its path.
  oauth: {
    client: 'shopify',
    headerName: 'X-Shopify-Access-Token',
    authorize: { requireGrantedScopes: true },
    tokenRequest: { grantTypeParam: false, redirectUriParam: false, expiringOffline: true },
  },
  build: (v) => {
    const graphql = (key: string, entityType: string, query: string, root: string, q: boolean) => ({
      key,
      entityType,
      path: '/graphql.json',
      method: 'POST',
      body: {
        query,
        variables: {
          first: '{{limit}}',
          after: '{{cursor}}',
          ...(q ? { q: 'updated_at:>={{since}}' } : {}),
        },
      },
      responseRoot: `data.${root}.nodes`,
      pagination: {
        kind: 'cursor',
        nextCursorPath: `data.${root}.pageInfo.endCursor`,
        hasMorePath: `data.${root}.pageInfo.hasNextPage`,
        in: 'body',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'createdAt',
      updatedAtPath: 'updatedAt',
    })
    const money = {
      amount: { path: 'totalPriceSet.shopMoney.amount', unit: 'major' as const },
      currency: { path: 'totalPriceSet.shopMoney.currencyCode' },
    }
    return {
      baseUrl: `https://${hostOf(v['shop'], 'myshopify.com')}/admin/api/2026-10`,
      auth: { kind: 'api_key_header', headerName: 'X-Shopify-Access-Token' },
      resources: [
        graphql('orders', 'order', SHOPIFY_ORDERS, 'orders', true),
        {
          ...graphql('paid_orders', 'payment', SHOPIFY_ORDERS, 'orders', true),
          recordFilter: { path: 'displayFinancialStatus', values: ['PAID'] },
        },
        graphql('customers', 'customer', SHOPIFY_CUSTOMERS, 'customers', false),
      ],
      fieldMaps: {
        orders: {
          label: { path: 'name' },
          ...money,
          status: { path: 'displayFulfillmentStatus' },
          relations: { customer: { path: 'customer.id', target: 'customers' } },
        },
        paid_orders: {
          ...money,
          confirmed: { path: 'displayFinancialStatus', values: ['PAID'] },
          relations: { outcome: { path: 'id', target: 'orders' } },
        },
        customers: { label: { path: 'displayName' } },
      },
      statusMaps: {
        order: {
          UNFULFILLED: 'created',
          IN_PROGRESS: 'committed',
          PARTIALLY_FULFILLED: 'committed',
          FULFILLED: 'completed',
          RESTOCKED: 'refunded',
        },
      },
    }
  },
}

const woocommerce: ApiPreset = {
  id: 'woocommerce',
  name: 'WooCommerce',
  category: 'ecommerce',
  region: 'global',
  method: 'api',
  account: ['siteUrl'],
  docsUrl: 'https://woocommerce.github.io/woocommerce-rest-api-docs/#list-all-orders',
  reads: L(
    'Заказы (сумма, валюта, статус), оплаченные заказы как платежи и покупателей.',
    'Orders (total, currency, status), paid orders as payments, and customers.',
  ),
  fields: [
    text(
      'siteUrl',
      L('Адрес сайта', 'Site URL'),
      L('Например, https://shop.example.com.', 'For example https://shop.example.com.'),
      { pattern: BASE_URL, placeholder: 'https://shop.example.com' },
    ),
    secret(
      'consumerKey',
      'username',
      L('Consumer key', 'Consumer key'),
      L(
        'WooCommerce → Настройки → Дополнительно → REST API → Добавить ключ с правами «Чтение».',
        'WooCommerce → Settings → Advanced → REST API → Add key with "Read" permissions.',
      ),
    ),
    secret(
      'consumerSecret',
      'password',
      L('Consumer secret', 'Consumer secret'),
      L('Показывается вместе с ключом.', 'Shown with the key.'),
    ),
  ],
  build: (v) => {
    const orders = (key: string, entityType: string) => ({
      key,
      entityType,
      path: '/orders',
      pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'date_created_gmt',
      updatedAtPath: 'date_modified_gmt',
      updatedSinceParam: 'modified_after',
    })
    const money = {
      amount: { path: 'total', unit: 'major' as const },
      currency: { path: 'currency' },
    }
    return {
      baseUrl: `${trimUrl(v['siteUrl'])}/wp-json/wc/v3`,
      auth: { kind: 'basic' },
      resources: [
        orders('orders', 'order'),
        {
          ...orders('paid_orders', 'payment'),
          recordFilter: { path: 'status', values: ['processing', 'completed'] },
        },
        {
          key: 'customers',
          entityType: 'customer',
          path: '/customers',
          pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
          pageSize: 100,
          idPath: 'id',
          createdAtPath: 'date_created_gmt',
          updatedAtPath: 'date_modified_gmt',
        },
      ],
      fieldMaps: {
        orders: {
          label: { path: 'number' },
          ...money,
          status: { path: 'status' },
          relations: { customer: { path: 'customer_id', target: 'customers' } },
        },
        paid_orders: {
          ...money,
          confirmed: { path: 'status', values: ['processing', 'completed'] },
          relations: { outcome: { path: 'id', target: 'orders' } },
        },
        customers: { label: { path: 'first_name' } },
      },
      statusMaps: {
        order: {
          pending: 'created',
          'on-hold': 'created',
          processing: 'committed',
          completed: 'completed',
          cancelled: 'cancelled',
          failed: 'cancelled',
          refunded: 'refunded',
        },
      },
    }
  },
}

const bigcommerce: ApiPreset = {
  id: 'bigcommerce',
  name: 'BigCommerce',
  category: 'ecommerce',
  region: 'global',
  method: 'api',
  account: ['storeHash'],
  docsUrl: 'https://developer.bigcommerce.com/docs/rest-management/orders#get-all-orders',
  reads: L(
    'Заказы (сумма, валюта, статус), оплаченные заказы как платежи и покупателей.',
    'Orders (total, currency, status), captured orders as payments, and customers.',
  ),
  fields: [
    text(
      'storeHash',
      L('Store hash', 'Store hash'),
      L(
        'Часть адреса API: api.bigcommerce.com/stores/{hash}.',
        'The API path part: api.bigcommerce.com/stores/{hash}.',
      ),
      { pattern: /^[a-z0-9]{1,32}$/ },
    ),
    secret(
      'token',
      'apiKey',
      L('Access token', 'Access token'),
      L(
        'Settings → Store-level API accounts → Create API account, Orders и Customers — read-only.',
        'Settings → Store-level API accounts → Create API account with read-only Orders and Customers.',
      ),
    ),
  ],
  build: (v) => {
    const orders = (key: string, entityType: string) => ({
      key,
      entityType,
      path: '/v2/orders',
      pagination: { kind: 'page', pageParam: 'page', sizeParam: 'limit', firstPage: 1 },
      pageSize: 200,
      idPath: 'id',
      createdAtPath: 'date_created',
      updatedAtPath: 'date_modified',
      updatedSinceParam: 'min_date_modified',
    })
    const money = {
      amount: { path: 'total_inc_tax', unit: 'major' as const },
      currency: { path: 'currency_code' },
    }
    return {
      baseUrl: `https://api.bigcommerce.com/stores/${v['storeHash']}`,
      auth: { kind: 'api_key_header', headerName: 'X-Auth-Token' },
      resources: [
        orders('orders', 'order'),
        {
          ...orders('paid_orders', 'payment'),
          recordFilter: { path: 'payment_status', values: ['captured', 'paid'] },
        },
        {
          key: 'customers',
          entityType: 'customer',
          path: '/v3/customers',
          responseRoot: 'data',
          pagination: { kind: 'page', pageParam: 'page', sizeParam: 'limit', firstPage: 1 },
          pageSize: 200,
          idPath: 'id',
          createdAtPath: 'date_created',
          updatedAtPath: 'date_modified',
        },
      ],
      fieldMaps: {
        orders: {
          ...money,
          status: { path: 'status' },
          relations: { customer: { path: 'customer_id', target: 'customers' } },
        },
        paid_orders: {
          ...money,
          confirmed: { path: 'payment_status', values: ['captured', 'paid'] },
          relations: { outcome: { path: 'id', target: 'orders' } },
        },
        customers: { label: { path: 'first_name' } },
      },
      statusMaps: {
        order: {
          Pending: 'created',
          'Awaiting Payment': 'created',
          'Awaiting Fulfillment': 'committed',
          Shipped: 'committed',
          Completed: 'completed',
          Cancelled: 'cancelled',
          Refunded: 'refunded',
        },
      },
    }
  },
}

const stripe: ApiPreset = {
  id: 'stripe',
  name: 'Stripe',
  category: 'payments',
  region: 'global',
  method: 'api',
  docsUrl: 'https://docs.stripe.com/api/charges/list',
  // docs.stripe.com/keys: keys are created on the Dashboard API keys page.
  keyUrl: 'https://dashboard.stripe.com/apikeys',
  keySteps: L(
    'API keys → Create restricted key: Charges, Refunds, Customers — Read, а также Connect → Accounts — Read, чтобы проверить ID аккаунта перед подключением и не создать дубль.',
    'API keys → Create restricted key: Charges, Refunds, Customers — Read, plus Connect → Accounts — Read to verify the account ID before creating a duplicate.',
  ),
  reads: L(
    'Платежи (успешные — как подтверждённые), возвраты и клиентов.',
    'Charges (succeeded ones as confirmed), refunds and customers.',
  ),
  fields: [
    secret(
      'secretKey',
      'token',
      L('Ограниченный ключ (rk_…)', 'Restricted key (rk_…)'),
      L(
        'Developers → API keys → Create restricted key: Charges, Refunds, Customers — Read.',
        'Developers → API keys → Create restricted key: Charges, Refunds, Customers — Read.',
      ),
    ),
  ],
  build: () => {
    const list = (key: string, entityType: string, path: string) => ({
      key,
      entityType,
      path,
      responseRoot: 'data',
      pagination: {
        kind: 'cursor',
        cursorParam: 'starting_after',
        nextCursorFromRecord: 'id',
        hasMorePath: 'has_more',
        sizeParam: 'limit',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'created',
      updatedSinceParam: 'created[gte]',
      dateFormat: 'unix',
    })
    const money = {
      amount: { path: 'amount', unit: 'minor' as const },
      currency: { path: 'currency' },
    }
    return {
      baseUrl: 'https://api.stripe.com/v1',
      auth: { kind: 'bearer' },
      resources: [
        list('charges', 'payment', '/charges'),
        list('refunds', 'payment', '/refunds'),
        list('customers', 'customer', '/customers'),
      ],
      fieldMaps: {
        charges: {
          ...money,
          confirmed: { path: 'status', values: ['succeeded'] },
          relations: { customer: { path: 'customer', target: 'customers' } },
        },
        refunds: {
          ...money,
          confirmed: { path: 'status', values: ['succeeded'] },
          refund: { path: 'object', values: ['refund'] },
        },
        customers: { label: { path: 'name' } },
      },
    }
  },
}

const square: ApiPreset = {
  id: 'square',
  name: 'Square',
  category: 'payments',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developer.squareup.com/reference/square/payments-api/list-payments',
  reads: L(
    'Платежи (завершённые — как подтверждённые), возвраты и клиентов.',
    'Payments (completed ones as confirmed), refunds and customers.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Access token', 'Access token'),
      L(
        'Developer Dashboard → ваше приложение → Credentials → Production access token.',
        'Developer Dashboard → your application → Credentials → Production access token.',
      ),
    ),
  ],
  build: () => {
    const list = (key: string, entityType: string, path: string, root: string, since = true) => ({
      key,
      entityType,
      path,
      responseRoot: root,
      pagination: {
        kind: 'cursor',
        cursorParam: 'cursor',
        nextCursorPath: 'cursor',
        sizeParam: 'limit',
      },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'created_at',
      updatedAtPath: 'updated_at',
      ...(since ? { updatedSinceParam: 'begin_time' } : {}),
    })
    const money = {
      amount: { path: 'amount_money.amount', unit: 'minor' as const },
      currency: { path: 'amount_money.currency' },
    }
    return {
      baseUrl: 'https://connect.squareup.com/v2',
      auth: { kind: 'bearer' },
      staticHeaders: { 'Square-Version': '2025-07-16' },
      resources: [
        list('payments', 'payment', '/payments', 'payments'),
        list('refunds', 'payment', '/refunds', 'refunds'),
        list('customers', 'customer', '/customers', 'customers', false),
      ],
      fieldMaps: {
        payments: {
          ...money,
          confirmed: { path: 'status', values: ['COMPLETED'] },
          relations: { customer: { path: 'customer_id', target: 'customers' } },
        },
        refunds: {
          ...money,
          confirmed: { path: 'status', values: ['COMPLETED'] },
          refund: { path: 'status', values: ['PENDING', 'COMPLETED', 'REJECTED', 'FAILED'] },
        },
        customers: { label: { path: 'given_name' } },
      },
    }
  },
}

const activecampaign: ApiPreset = {
  id: 'activecampaign',
  name: 'ActiveCampaign',
  category: 'marketing',
  region: 'global',
  method: 'api',
  account: ['account'],
  docsUrl: 'https://developers.activecampaign.com/reference/list-all-deals',
  reads: L(
    'Сделки (сумма, валюта, статус) и контакты.',
    'Deals (value, currency, status) and contacts.',
  ),
  fields: [
    text(
      'account',
      L('API URL аккаунта', 'Account API URL'),
      L(
        'Settings → Developer → URL, например acme.api-us1.com.',
        'Settings → Developer → URL, e.g. acme.api-us1.com.',
      ),
      { pattern: ACCOUNT, placeholder: 'acme.api-us1.com' },
    ),
    secret(
      'apiKey',
      'apiKey',
      L('API-ключ', 'API key'),
      L('Settings → Developer → Key.', 'Settings → Developer → Key.'),
    ),
  ],
  build: (v) => {
    const list = (
      key: string,
      entityType: string,
      path: string,
      root: string,
      updated: string,
    ) => ({
      key,
      entityType,
      path,
      responseRoot: root,
      pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
      pageSize: 100,
      idPath: 'id',
      createdAtPath: 'cdate',
      updatedAtPath: updated,
    })
    return {
      baseUrl: `https://${hostOf(v['account'], 'api-us1.com')}/api/3`,
      auth: { kind: 'api_key_header', headerName: 'Api-Token' },
      resources: [
        list('deals', 'opportunity', '/deals', 'deals', 'mdate'),
        list('contacts', 'customer', '/contacts', 'contacts', 'udate'),
      ],
      fieldMaps: {
        deals: {
          label: { path: 'title' },
          amount: { path: 'value', unit: 'minor' },
          currency: { path: 'currency' },
          status: { path: 'status' },
          relations: { customer: { path: 'contact', target: 'contacts' } },
        },
        contacts: { label: { path: 'firstName' } },
      },
      statusMaps: { opportunity: { '0': 'qualified', '1': 'completed', '2': 'lost' } },
    }
  },
}

const mailchimp: ApiPreset = {
  id: 'mailchimp',
  name: 'Mailchimp',
  category: 'marketing',
  region: 'global',
  method: 'api',
  account: ['server', 'listId'],
  docsUrl: 'https://mailchimp.com/developer/marketing/api/list-members/list-members-info/',
  reads: L(
    'Подписчиков аудитории как обращения со статусом подписки.',
    'Audience members as leads with their subscription status.',
  ),
  fields: [
    text(
      'server',
      L('Дата-центр', 'Data center'),
      L(
        'Часть API-ключа после дефиса, например us6.',
        'The part of the API key after the dash, e.g. us6.',
      ),
      { pattern: /^[a-z]{2,4}\d{1,3}$/, placeholder: 'us6' },
    ),
    secret(
      'apiKey',
      'password',
      L('API-ключ', 'API key'),
      L(
        'Profile → Extras → API keys → Create A Key.',
        'Profile → Extras → API keys → Create A Key.',
      ),
    ),
    {
      ...secret(
        'login',
        'username',
        L('Имя для входа', 'Login name'),
        L(
          'Mailchimp принимает любое значение; оставьте как есть.',
          'Mailchimp accepts any value; leave it as is.',
        ),
      ),
      default: 'aera',
    },
    text(
      'listId',
      L('ID аудитории', 'Audience ID'),
      L(
        'Audience → Settings → Audience name and defaults → Audience ID.',
        'Audience → Settings → Audience name and defaults → Audience ID.',
      ),
      { pattern: /^[a-z0-9]{1,32}$/ },
    ),
  ],
  build: (v) => ({
    baseUrl: `https://${v['server']}.api.mailchimp.com/3.0`,
    auth: { kind: 'basic' },
    resources: [
      {
        key: 'members',
        entityType: 'lead',
        path: `/lists/${v['listId']}/members`,
        responseRoot: 'members',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'count' },
        pageSize: 200,
        idPath: 'id',
        createdAtPath: 'timestamp_opt',
        updatedAtPath: 'last_changed',
        updatedSinceParam: 'since_last_changed',
      },
    ],
    fieldMaps: { members: { status: { path: 'status' } } },
    statusMaps: {
      lead: { pending: 'created', subscribed: 'qualified', unsubscribed: 'lost', cleaned: 'lost' },
    },
  }),
}

const intercom: ApiPreset = {
  id: 'intercom',
  name: 'Intercom',
  category: 'support',
  region: 'global',
  method: 'api',
  docsUrl:
    'https://developers.intercom.com/docs/references/rest-api/api.intercom.io/contacts/listcontacts',
  reads: L(
    'Контакты: лиды — как обращения, пользователи — как клиенты.',
    'Contacts: leads as leads, users as customers.',
  ),
  fields: [
    {
      key: 'region',
      label: L('Регион данных Intercom', 'Intercom data region'),
      help: L(
        'Выберите регион workspace: США, Европа или Австралия. Для Google входа регион должен совпадать.',
        'Choose the workspace region: US, Europe or Australia. Google sign-in needs the matching region.',
      ),
      options: [
        { value: 'us', label: L('США', 'US') },
        { value: 'eu', label: L('Европа', 'Europe') },
        { value: 'au', label: L('Австралия', 'Australia') },
      ],
      default: 'us',
    },
    secret(
      'token',
      'token',
      L('Access token', 'Access token'),
      L(
        'Developer Hub → ваше приложение → Configure → Authentication → Access token (права только на чтение).',
        'Developer Hub → your app → Configure → Authentication → Access token (read-only permissions).',
      ),
    ),
  ],
  account: ['region'],
  manualTokenAllowed: false,
  oauth: {
    client: 'intercom',
    tokenRequest: { grantTypeParam: false, redirectUriParam: false },
    tokenResponse: { refreshTokenPath: false, expiresInPath: false },
  },
  build: (values) => {
    const contacts = (key: string, entityType: string, role: string) => ({
      key,
      entityType,
      path: '/contacts',
      responseRoot: 'data',
      pagination: {
        kind: 'cursor',
        cursorParam: 'starting_after',
        nextCursorPath: 'pages.next.starting_after',
        sizeParam: 'per_page',
      },
      pageSize: 150,
      idPath: 'id',
      createdAtPath: 'created_at',
      updatedAtPath: 'updated_at',
      recordFilter: { path: 'role', values: [role] },
    })
    return {
      baseUrl: intercomApiOrigin(values['region']),
      auth: { kind: 'bearer' },
      staticHeaders: { 'Intercom-Version': '2.11' },
      resources: [contacts('users', 'customer', 'user'), contacts('leads', 'lead', 'lead')],
      fieldMaps: { users: { label: { path: 'name' } }, leads: { status: { path: 'role' } } },
    }
  },
}

const calendly: ApiPreset = {
  id: 'calendly',
  name: 'Calendly',
  category: 'booking',
  region: 'global',
  method: 'api',
  docsUrl: 'https://developer.calendly.com/api-docs/2d5ed9bbd2952-list-events',
  reads: L(
    'Запланированные встречи организации как записи: активна или отменена.',
    'Scheduled events of the organization as bookings: active or cancelled.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Personal access token', 'Personal access token'),
      L(
        'Integrations & apps → API and webhooks → Generate new token.',
        'Integrations & apps → API and webhooks → Generate new token.',
      ),
    ),
  ],
  discover: {
    baseUrl: 'https://api.calendly.com',
    auth: { kind: 'bearer' },
    path: '/users/me',
    values: { organization: 'resource.current_organization' },
  },
  build: (v) => ({
    baseUrl: 'https://api.calendly.com',
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'events',
        entityType: 'booking',
        path: '/scheduled_events',
        query: { organization: v['organization']!, sort: 'start_time:asc' },
        responseRoot: 'collection',
        pagination: {
          kind: 'cursor',
          cursorParam: 'page_token',
          nextCursorPath: 'pagination.next_page_token',
          sizeParam: 'count',
        },
        pageSize: 100,
        idPath: 'uri',
        createdAtPath: 'created_at',
        updatedAtPath: 'updated_at',
        updatedSinceParam: 'min_start_time',
      },
    ],
    fieldMaps: { events: { status: { path: 'status' } } },
    statusMaps: { booking: { active: 'committed', canceled: 'cancelled' } },
  }),
}

const airtable: ApiPreset = {
  id: 'airtable',
  name: 'Airtable',
  category: 'other',
  region: 'global',
  method: 'api',
  account: ['baseId'],
  docsUrl: 'https://airtable.com/developers/web/api/list-records',
  reads: L(
    'Записи одной таблицы как сделки, заказы, обращения или клиенты: сумма и статус из выбранных полей.',
    'Records of one table as deals, orders, leads or customers: amount and status from chosen fields.',
  ),
  fields: [
    secret(
      'token',
      'token',
      L('Personal access token', 'Personal access token'),
      L(
        'airtable.com/create/tokens → Create token, scope data.records:read, доступ к нужной базе.',
        'airtable.com/create/tokens → Create token with data.records:read on the base.',
      ),
    ),
    text(
      'baseId',
      L('ID базы', 'Base ID'),
      L('Из адреса: airtable.com/appXXXX/…', 'From the URL: airtable.com/appXXXX/…'),
      {
        pattern: /^app[A-Za-z0-9]{14}$/,
      },
    ),
    text(
      'tableId',
      L('ID таблицы', 'Table ID'),
      L('Из адреса: …/tblXXXX/…', 'From the URL: …/tblXXXX/…'),
      {
        pattern: /^tbl[A-Za-z0-9]{14}$/,
      },
    ),
    text(
      'entity',
      L('Что хранится в таблице', 'What the table holds'),
      L('Тип записей для AERA.', 'Record type for AERA.'),
      {
        default: 'opportunity',
        options: [
          { value: 'opportunity', label: L('Сделки', 'Deals') },
          { value: 'order', label: L('Заказы', 'Orders') },
          { value: 'lead', label: L('Обращения', 'Leads') },
          { value: 'customer', label: L('Клиенты', 'Customers') },
          { value: 'booking', label: L('Записи и встречи', 'Bookings and meetings') },
          { value: 'product_or_service', label: L('Товары и услуги', 'Products and services') },
          {
            value: 'external_task',
            label: L('Задачи (только чтение)', 'External tasks (read-only)'),
          },
        ],
      },
    ),
    text(
      'amountField',
      L('ID поля суммы', 'Amount field ID'),
      L(
        'Необязательно. Поле → Edit field → «Copy field ID» (fldXXXX).',
        'Optional. Field → Edit field → "Copy field ID" (fldXXXX).',
      ),
      { optional: true, pattern: /^fld[A-Za-z0-9]{14}$/ },
    ),
    text(
      'statusField',
      L('ID поля статуса', 'Status field ID'),
      L('Необязательно, так же (fldXXXX).', 'Optional, same way (fldXXXX).'),
      { optional: true, pattern: /^fld[A-Za-z0-9]{14}$/ },
    ),
    text(
      'labelField',
      L('ID основного поля названия', 'Primary record name field ID'),
      L(
        'Необязательно. При OAuth AERA безопасно определяет основное поле из схемы Airtable.',
        'Optional. With OAuth, AERA discovers this field from Airtable schema.',
      ),
      { optional: true, pattern: /^fld[A-Za-z0-9]{14}$/ },
    ),
    currencyField('USD'),
  ],
  // Keep personal-access-token connections working; new customers can grant a read-only
  // Airtable OAuth token through the existing server-side source flow instead of pasting a PAT.
  oauth: { client: 'airtable' },
  build: (v) => {
    const entity = v['entity']!
    const money = entity === 'opportunity' || entity === 'order'
    const map = {
      ...(v['labelField'] ? { label: { path: `fields.${v['labelField']}` } } : {}),
      ...(money && v['amountField']
        ? {
            amount: { path: `fields.${v['amountField']}`, unit: 'major' as const },
            currency: { fixed: v['currency']! },
          }
        : {}),
      ...(['opportunity', 'order', 'lead', 'booking', 'external_task'].includes(entity) &&
      v['statusField']
        ? { status: { path: `fields.${v['statusField']}` } }
        : {}),
    }
    return {
      baseUrl: 'https://api.airtable.com/v0',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'records',
          entityType: entity,
          path: `/${v['baseId']}/${v['tableId']}`,
          query: { returnFieldsByFieldId: 'true' },
          responseRoot: 'records',
          pagination: {
            kind: 'cursor',
            cursorParam: 'offset',
            nextCursorPath: 'offset',
            sizeParam: 'pageSize',
          },
          pageSize: 100,
          idPath: 'id',
          createdAtPath: 'createdTime',
        },
      ],
      fieldMaps: { records: map },
    }
  },
}

// ---------------------------------------------------------------------------------------------
// Ad cabinets and analytics (ADR-018).

const AD_ACCOUNT = /^(?:act_)?\d{1,20}$/
const GOOGLE_CUSTOMER = /^\d{3}-?\d{3}-?\d{4}$/
const digitsOf = (value: string | undefined) => (value ?? '').replace(/\D/g, '')

const googleAds: ApiPreset = {
  id: 'google-ads',
  name: 'Google Ads',
  category: 'advertising',
  region: 'global',
  method: 'api',
  account: ['customerId'],
  docsUrl: 'https://developers.google.com/google-ads/api/rest/common/search',
  reads: L(
    'Расходы, показы и клики по каждой кампании за каждый день (GAQL-запрос к ресурсу campaign).',
    'Cost, impressions and clicks per campaign per day (a GAQL query on the campaign resource).',
  ),
  notes: L(
    'Только через OAuth: Google Ads API требует OAuth-входа и developer token приложения AERA. Стоимость приходит в микроединицах валюты аккаунта; AERA переводит её точно.',
    'OAuth only: the Google Ads API needs an OAuth sign-in plus the AERA app developer token. Cost arrives in micros of the account currency; AERA converts it exactly.',
  ),
  fields: [
    text(
      'customerId',
      L('ID клиента Google Ads', 'Google Ads customer ID'),
      L(
        'Десять цифр вверху кабинета Google Ads, например 123-456-7890.',
        'The ten digits at the top of Google Ads, e.g. 123-456-7890.',
      ),
      { pattern: GOOGLE_CUSTOMER, placeholder: '123-456-7890' },
    ),
    text(
      'loginCustomerId',
      L('ID управляющего аккаунта (MCC)', 'Manager account (MCC) ID'),
      L(
        'Только если доступ к аккаунту идёт через управляющий аккаунт: его ID. Иначе оставьте пустым.',
        'Only when access goes through a manager account: its ID. Otherwise leave empty.',
      ),
      { optional: true, pattern: GOOGLE_CUSTOMER },
    ),
    currencyField('USD'),
    utmCampaignField(),
    ...adChannelFields(),
  ],
  oauth: { client: 'google-ads' },
  build: (v) => ({
    baseUrl: 'https://googleads.googleapis.com/v25',
    auth: { kind: 'oauth2', client: 'google-ads' },
    staticHeaders: v['loginCustomerId']
      ? { 'login-customer-id': digitsOf(v['loginCustomerId']) }
      : {},
    resources: [
      {
        key: 'campaign_days',
        entityType: 'marketing_performance',
        path: `/customers/${digitsOf(v['customerId'])}/googleAds:search`,
        method: 'POST',
        body: {
          query:
            "SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE segments.date BETWEEN '{{since}}' AND '{{now}}'",
          pageToken: '{{cursor}}',
        },
        dateFormat: 'date',
        maxLookbackDays: 365,
        responseRoot: 'results',
        // Google fixes the page size (10,000 rows); `nextPageToken` continues the result set.
        pagination: { kind: 'cursor', in: 'body', nextCursorPath: 'nextPageToken' },
        fixedPageSize: 10_000,
        idPath: 'segments.date',
        idSuffixPaths: ['campaign.id'],
        createdAtPath: 'segments.date',
      },
    ],
    fieldMaps: {
      campaign_days: {
        amount: { path: 'metrics.costMicros', unit: 'micro' },
        currency: { fixed: v['currency']! },
        campaignId: { path: 'campaign.id' },
        campaignName: { path: 'campaign.name' },
        impressions: { path: 'metrics.impressions' },
        clicks: { path: 'metrics.clicks' },
        adAccountId: { fixed: digitsOf(v['customerId']) },
        ...adUtmMap(v, 'campaign.id'),
      },
    },
  }),
}

const metaAds: ApiPreset = {
  id: 'meta-ads',
  name: 'Meta Ads (Facebook, Instagram)',
  category: 'advertising',
  region: 'global',
  method: 'api',
  account: ['adAccountId'],
  docsUrl: 'https://developers.facebook.com/docs/marketing-api/reference/ad-account/insights/',
  reads: L(
    'Расходы, показы и клики по каждой кампании за каждый день (Insights рекламного аккаунта, level=campaign).',
    'Spend, impressions and clicks per campaign per day (ad account Insights, level=campaign).',
  ),
  notes: L(
    'Нужен токен с правом ads_read — например, токен системного пользователя в Meta Business Manager. Валюта берётся из отчёта (account_currency).',
    'Needs a token with ads_read — for example a system user token in Meta Business Manager. The currency comes from the report (account_currency).',
  ),
  fields: [
    text(
      'adAccountId',
      L('ID рекламного аккаунта', 'Ad account ID'),
      L(
        'Число из Ads Manager (можно с префиксом act_).',
        'The number from Ads Manager (the act_ prefix is optional).',
      ),
      { pattern: AD_ACCOUNT, placeholder: 'act_1234567890' },
    ),
    utmCampaignField(),
    ...adChannelFields(),
    secret(
      'accessToken',
      'apiKey',
      L('Токен доступа (ads_read)', 'Access token (ads_read)'),
      L(
        'Business Manager → Пользователи → Системные пользователи → Сгенерировать токен с правом ads_read для этого рекламного аккаунта.',
        'Business Manager → Users → System users → Generate token with ads_read for this ad account.',
      ),
    ),
  ],
  // Facebook Login with ads_read; the token is traded for a ~60-day one and has no refresh, so
  // the customer reconnects when it expires.
  oauth: {
    client: 'meta-ads',
    paramName: 'access_token',
    tokenRequest: { grantTypeParam: false },
    tokenUpgrade: { grantType: 'fb_exchange_token', tokenParam: 'fb_exchange_token' },
    tokenResponse: { refreshTokenPath: false },
  },
  build: (v) => ({
    baseUrl: 'https://graph.facebook.com/v25.0',
    auth: { kind: 'query_param', paramName: 'access_token' },
    resources: [
      {
        key: 'campaign_days',
        entityType: 'marketing_performance',
        path: `/act_${digitsOf(v['adAccountId'])}/insights`,
        query: {
          level: 'campaign',
          time_increment: '1',
          fields: 'campaign_id,campaign_name,spend,impressions,clicks,date_start,account_currency',
          time_range: '{"since":"{{since}}","until":"{{now}}"}',
        },
        dateFormat: 'date',
        maxLookbackDays: 365,
        responseRoot: 'data',
        pagination: {
          kind: 'cursor',
          cursorParam: 'after',
          nextCursorPath: 'paging.cursors.after',
          sizeParam: 'limit',
        },
        pageSize: 100,
        idPath: 'date_start',
        idSuffixPaths: ['campaign_id'],
        createdAtPath: 'date_start',
      },
    ],
    fieldMaps: {
      campaign_days: {
        amount: { path: 'spend', unit: 'major' },
        currency: { path: 'account_currency' },
        campaignId: { path: 'campaign_id' },
        campaignName: { path: 'campaign_name' },
        impressions: { path: 'impressions' },
        clicks: { path: 'clicks' },
        adAccountId: { fixed: digitsOf(v['adAccountId']) },
        ...adUtmMap(v, 'campaign_id'),
      },
    },
  }),
}

const googleAnalytics: ApiPreset = {
  id: 'google-analytics',
  name: 'Google Analytics 4',
  category: 'analytics',
  region: 'global',
  method: 'api',
  account: ['propertyId'],
  docsUrl:
    'https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport',
  reads: L(
    'Покупки электронной коммерции по ID транзакции и доходу (purchaseRevenue) — как заказы с сайта (ожидаемая, не оплаченная выручка).',
    'E-commerce purchases by transaction ID and purchaseRevenue — as site-reported orders (expected, not paid revenue).',
  ),
  notes: L(
    'Только через OAuth (Google Analytics Data API). Нужна настроенная электронная коммерция; данные GA4 не подтверждают оплату.',
    'OAuth only (Google Analytics Data API). E-commerce must be set up; GA4 data never confirms a payment.',
  ),
  fields: [
    text(
      'propertyId',
      L('ID ресурса GA4', 'GA4 property ID'),
      L(
        'Администратор → Настройки ресурса → Идентификатор ресурса (только цифры).',
        'Admin → Property settings → Property ID (digits only).',
      ),
      { pattern: DIGITS, placeholder: '123456789' },
    ),
    currencyField('USD'),
    timezoneField('+00:00'),
  ],
  oauth: { client: 'google-analytics' },
  build: (v) => ({
    baseUrl: 'https://analyticsdata.googleapis.com/v1beta',
    auth: { kind: 'oauth2', client: 'google-analytics' },
    timezone: v['timezone']!,
    resources: [
      {
        key: 'purchases',
        entityType: 'order',
        path: `/properties/${v['propertyId']}:runReport`,
        method: 'POST',
        body: {
          dateRanges: [{ startDate: '{{since}}', endDate: '{{now}}' }],
          dimensions: [{ name: 'transactionId' }, { name: 'date' }],
          metrics: [{ name: 'purchaseRevenue' }],
          dimensionFilter: {
            notExpression: {
              filter: { fieldName: 'transactionId', stringFilter: { value: '(not set)' } },
            },
          },
          limit: '{{limit}}',
          offset: '{{offset}}',
        },
        dateFormat: 'date',
        maxLookbackDays: 365,
        responseRoot: 'rows',
        pagination: { kind: 'offset', in: 'body' },
        pageSize: 200,
        idPath: 'dimensionValues[0].value',
        createdAtPath: 'dimensionValues[1].value',
        timestampFormat: 'compact',
      },
    ],
    fieldMaps: {
      purchases: {
        amount: { path: 'metricValues[0].value', unit: 'major' },
        currency: { fixed: v['currency']! },
      },
    },
  }),
}

export const GLOBAL_PRESETS: Preset[] = [
  hubspot,
  pipedrive,
  freshsales,
  monday,
  close,
  copper,
  keap,
  zendeskSell,
  odoo,
  kommo,
  shopify,
  woocommerce,
  bigcommerce,
  stripe,
  square,
  activecampaign,
  mailchimp,
  intercom,
  calendly,
  airtable,
  googleAds,
  metaAds,
  googleAnalytics,
]
