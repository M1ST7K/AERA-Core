import { expect, it } from 'vitest'
import { extractRecord } from '@aera/connector-rest'
import { mappedState } from '@aera/domain'
import { compileOAuthPreset, compilePreset } from './compile'
import { RU_PRESETS } from './ru'
import { describePresetFixtures, HISTORY_FROM, NOW, type Fixture } from './testing'
import { presetById, publicPreset } from './index'

const d = (s: string) => `2026-09-${s}`

const RU_FIXTURES: Record<string, Fixture> = {
  bitrix24: {
    values: { portal: 'https://acme.bitrix24.ru/', webhook: '1/k3y9secret' },
    envelope: { total: 2, time: {} },
    // Classic CRM mode (with leads), crm.settings.mode.get.
    responses: { '/crm.settings.mode.get.json': { result: 1, time: {} } },
    records: {
      deals: [
        {
          ID: '11',
          TITLE: 'Поставка',
          STAGE_ID: 'WON',
          OPPORTUNITY: '15000.00',
          CURRENCY_ID: 'RUB',
          CONTACT_ID: '7',
          LEAD_ID: '3',
          DATE_CREATE: `${d('01')}T10:00:00+03:00`,
          DATE_MODIFY: `${d('02')}T10:00:00+03:00`,
        },
        {
          ID: '12',
          TITLE: 'Монтаж',
          STAGE_ID: 'NEW',
          OPPORTUNITY: '0.00',
          CURRENCY_ID: 'RUB',
          CONTACT_ID: null,
          LEAD_ID: null,
          DATE_CREATE: `${d('03')}T10:00:00+03:00`,
          DATE_MODIFY: `${d('03')}T11:00:00+03:00`,
        },
      ],
      leads: [
        {
          ID: '3',
          STATUS_ID: 'CONVERTED',
          CONTACT_ID: '7',
          DATE_CREATE: `${d('01')}T09:00:00+03:00`,
          DATE_MODIFY: `${d('01')}T09:30:00+03:00`,
        },
      ],
      contacts: [
        {
          ID: '7',
          NAME: 'Иван',
          DATE_CREATE: `${d('01')}T08:00:00+03:00`,
          DATE_MODIFY: `${d('01')}T08:00:00+03:00`,
        },
      ],
    },
    expected: [
      {
        resource: 'deals',
        id: '11',
        type: 'opportunity',
        amountMinor: 1_500_000,
        currency: 'RUB',
        status: 'WON',
        customer: '7',
        occurredAt: '2026-09-01T07:00:00.000Z',
      },
      {
        resource: 'deals',
        id: '12',
        type: 'opportunity',
        label: 'Монтаж',
        amountMinor: 0,
        status: 'NEW',
      },
      { resource: 'leads', id: '3', type: 'lead', status: 'CONVERTED', customer: '7' },
      { resource: 'contacts', id: '7', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/rest/1/k3y9secret/crm.deal.list.json')
      expect(r.url.searchParams.get('filter[>DATE_MODIFY]')).toBe(HISTORY_FROM)
    },
  },
  retailcrm: {
    values: { account: 'acme', apiKey: 'rk', currency: 'RUB', timezone: '+03:00' },
    envelope: {
      success: true,
      pagination: { limit: 1, totalCount: 2, currentPage: 1, totalPageCount: 2 },
    },
    records: {
      orders: [
        {
          id: 101,
          number: '101A',
          createdAt: '2026-09-05 12:00:00',
          status: 'complete',
          totalSumm: 2490.5,
          customer: { id: 55, type: 'customer' },
        },
        {
          id: 102,
          number: '102A',
          createdAt: '2026-09-06 12:00:00',
          status: 'cancel-other',
          totalSumm: 990,
          customer: { id: 55 },
        },
      ],
      customers: [{ id: 55, firstName: 'Анна', createdAt: '2026-08-01 10:00:00' }],
    },
    expected: [
      {
        resource: 'orders',
        id: '101',
        type: 'order',
        amountMinor: 249_050,
        currency: 'RUB',
        status: 'complete',
        customer: '55',
        occurredAt: '2026-09-05T09:00:00.000Z',
      },
      { resource: 'orders', id: '102', type: 'order', amountMinor: 99_000, status: 'cancel-other' },
      { resource: 'customers', id: '55', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.host).toBe('acme.retailcrm.ru')
      expect(r.headers['X-API-KEY']).toBe('rk')
    },
  },
  onec_odata: {
    values: {
      baseUrl: 'https://1c.acme.ru/trade/',
      configuration: 'ut11',
      username: 'aera',
      password: 'pw',
      currency: 'RUB',
      timezone: '+03:00',
    },
    envelope: { 'odata.metadata': 'https://1c.acme.ru/trade/odata/standard.odata/$metadata' },
    records: {
      orders: [
        {
          Ref_Key: 'a1b2',
          Number: '00001',
          Date: '2026-09-10T15:00:00',
          Posted: true,
          DeletionMark: false,
          СуммаДокумента: 12500.75,
          Статус: 'Закрыт',
          Партнер_Key: 'p1',
        },
        {
          Ref_Key: 'a1b3',
          Number: '00002',
          Date: '2026-09-11T15:00:00',
          Posted: false,
          DeletionMark: true,
          СуммаДокумента: 1,
          Статус: 'НеСогласован',
          Партнер_Key: 'p1',
        },
        {
          Ref_Key: 'a1b4',
          Number: '00003',
          Date: '2026-09-12T15:00:00',
          Posted: false,
          DeletionMark: false,
          СуммаДокумента: 300,
          Статус: 'КОтгрузке',
          Партнер_Key: 'p1',
        },
      ],
      payments: [
        {
          Ref_Key: 'pay1',
          Date: '2026-09-11T09:00:00',
          Posted: true,
          DeletionMark: false,
          СуммаДокумента: '12500.75',
        },
      ],
      customers: [{ Ref_Key: 'p1', Description: 'ООО Ромашка', DeletionMark: false }],
    },
    expected: [
      {
        resource: 'orders',
        id: 'a1b2',
        type: 'order',
        amountMinor: 1_250_075,
        status: 'Закрыт',
        customer: 'p1',
        occurredAt: '2026-09-10T12:00:00.000Z',
      },
      { resource: 'orders', id: 'a1b4', type: 'order', amountMinor: 30_000, status: 'КОтгрузке' },
      {
        resource: 'payments',
        id: 'pay1',
        type: 'payment',
        amountMinor: 1_250_075,
        confirmed: true,
        direction: 'incoming',
      },
      { resource: 'customers', id: 'p1', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe(`Basic ${Buffer.from('aera:pw').toString('base64')}`)
      expect(decodeURIComponent(r.url.pathname)).toBe(
        '/trade/odata/standard.odata/Document_ЗаказКлиента',
      )
      expect(r.url.searchParams.get('$format')).toBe('json')
    },
  },
  moysklad: {
    values: { token: 'ms-token', currency: 'RUB' },
    envelope: { context: { employee: { meta: {} } }, meta: { size: 2, limit: 1, offset: 0 } },
    records: {
      orders: [
        {
          id: 'o-1',
          name: '00001',
          created: '2026-09-01 10:00:00.000',
          updated: '2026-09-02 10:00:00.000',
          sum: 150000,
          state: { name: 'Доставлен' },
          agent: { id: 'cp-1', name: 'Покупатель' },
        },
        {
          id: 'o-2',
          name: '00002',
          created: '2026-09-03 10:00:00.000',
          updated: '2026-09-03 10:00:00.000',
          sum: 0,
          state: { name: 'Новый' },
          agent: { id: 'cp-1' },
        },
        {
          id: 'o-3',
          name: '00003',
          created: '2026-09-04 10:00:00.000',
          updated: '2026-09-04 10:00:00.000',
          sum: 205000,
          state: { name: 'Собран ОПЛАЧЕН', stateType: 'Regular' },
          agent: { id: 'cp-1' },
        },
      ],
      retail: [
        {
          id: 'rd-1',
          name: '00310',
          created: '2026-09-04 19:53:20.880',
          updated: '2026-09-04 19:53:20.709',
          sum: 205000,
          applicable: true,
          agent: { id: 'cp-1' },
        },
      ],
      payments: [
        {
          id: 'pi-1',
          created: '2026-09-02 11:00:00.000',
          updated: '2026-09-02 11:00:00.000',
          sum: 150000,
          applicable: true,
          agent: { id: 'cp-1' },
        },
      ],
      retail_returns: [
        {
          meta: { type: 'retailsalesreturn' },
          id: 'rr-1',
          name: '00004',
          created: '2026-09-05 12:00:00.000',
          updated: '2026-09-05 12:00:00.000',
          sum: 50000,
          applicable: true,
          agent: { id: 'cp-1' },
        },
      ],
      counterparties: [
        {
          id: 'cp-1',
          name: 'Покупатель',
          created: '2026-08-01 10:00:00.000',
          updated: '2026-08-01 10:00:00.000',
        },
      ],
    },
    expected: [
      {
        resource: 'orders',
        id: 'o-1',
        type: 'order',
        amountMinor: 150_000,
        currency: 'RUB',
        status: 'Доставлен',
        customer: 'cp-1',
        occurredAt: '2026-09-01T07:00:00.000Z',
      },
      { resource: 'orders', id: 'o-2', type: 'order', amountMinor: 0, status: 'Новый' },
      {
        resource: 'orders',
        id: 'o-3',
        type: 'order',
        amountMinor: 205_000,
        status: 'Собран ОПЛАЧЕН',
      },
      {
        resource: 'retail',
        id: 'rd-1',
        type: 'payment',
        amountMinor: 205_000,
        confirmed: true,
        customer: 'cp-1',
      },
      {
        resource: 'retail_returns',
        id: 'rr-1',
        type: 'payment',
        amountMinor: 50_000,
        direction: 'refund',
        confirmed: true,
      },
      { resource: 'payments', id: 'pi-1', type: 'payment', amountMinor: 150_000, confirmed: true },
      { resource: 'counterparties', id: 'cp-1', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe('Bearer ms-token')
      // MoySklad rejects a bare application/json Accept with HTTP 400 (error 1062).
      expect(r.headers['Accept']).toBe('application/json;charset=utf-8')
      expect(r.url.searchParams.get('expand')).toBe('state,agent')
    },
  },
  yclients: {
    values: { companyId: '4564', partnerToken: 'partner-tok-1', userToken: 'user-tok-1' },
    envelope: { success: true, meta: { total_count: 2 } },
    records: {
      records: [
        {
          id: 2,
          company_id: 4564,
          services: [{ id: 1, cost: 100 }],
          datetime: '2026-09-16T16:00:00+09:00',
          create_date: '2026-09-16T20:35:11+0900',
          last_change_date: '2026-09-16T20:35:15+0900',
          attendance: 1,
          deleted: false,
          client: null,
        },
        {
          id: 9,
          company_id: 4564,
          services: [],
          datetime: '2026-09-17T12:00:00+03:00',
          create_date: '2026-09-15T10:00:00+0300',
          last_change_date: '2026-09-15T10:00:00+0300',
          attendance: -1,
          deleted: false,
          client: { id: 5 },
        },
        { id: 10, deleted: true, attendance: 0, create_date: '2026-09-15T10:00:00+0300' },
      ],
    },
    expected: [
      {
        resource: 'records',
        id: '2',
        type: 'booking',
        amountMinor: null,
        status: '1',
        occurredAt: '2026-09-16T11:35:11.000Z',
      },
      { resource: 'records', id: '9', type: 'booking', amountMinor: null, status: '-1' },
    ],
    auth: (r) => {
      expect(r.headers['Authorization']).toBe('Bearer partner-tok-1, User user-tok-1')
      expect(r.headers['Accept']).toBe('application/vnd.yclients.v2+json')
      expect(r.headers['accept']).toBeUndefined()
      expect(r.url.pathname).toBe('/api/v1/records/4564')
      expect(r.url.searchParams.get('changed_after')).toBe('2026-07-01')
    },
  },
  salesap: {
    values: { token: 's2', currency: 'RUB' },
    envelope: { meta: { 'page-count': 2 } },
    records: {
      deals: [
        {
          id: '301',
          type: 'deals',
          attributes: {
            name: 'Сделка',
            amount: 50000,
            'created-at': '2026-09-01T10:00:00.000+03:00',
            'updated-at': '2026-09-02T10:00:00.000+03:00',
          },
          relationships: { stage: { data: { id: '12', type: 'deal-stages' } } },
        },
        {
          id: '302',
          type: 'deals',
          attributes: {
            name: 'Сделка 2',
            amount: null,
            'created-at': '2026-09-03T10:00:00.000+03:00',
            'updated-at': '2026-09-03T10:00:00.000+03:00',
          },
          relationships: { stage: { data: { id: '13', type: 'deal-stages' } } },
        },
      ],
      contacts: [
        {
          id: '9',
          type: 'contacts',
          attributes: {
            'first-name': 'Олег',
            'created-at': '2026-08-01T10:00:00.000+03:00',
            'updated-at': '2026-08-01T10:00:00.000+03:00',
          },
        },
      ],
    },
    expected: [
      { resource: 'deals', id: '301', type: 'opportunity', amountMinor: 5_000_000, status: '12' },
      { resource: 'deals', id: '302', type: 'opportunity', amountMinor: null, status: '13' },
      { resource: 'contacts', id: '9', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe('Bearer s2')
      expect(r.url.searchParams.get('page[number]')).toBe('1')
    },
  },
  moyklass: {
    values: { apiKey: 'mk-key', currency: 'RUB' },
    envelope: { stats: { totalItems: 2 } },
    records: {
      users: [
        {
          id: 1,
          name: 'Иванов Петр',
          createdAt: '2026-08-12T13:00:12.000Z',
          updatedAt: '2026-08-12T13:00:12.000Z',
        },
      ],
      joins: [
        {
          id: 300,
          userId: 1,
          classId: 400,
          price: 6000,
          statusId: 2,
          createdAt: '2026-09-01T10:00:00.000Z',
          updatedAt: '2026-09-01T10:00:00.000Z',
        },
      ],
      payments: [
        { id: 1, userId: 1, date: '2026-09-14', summa: 1990, optype: 'income' },
        { id: 2, userId: 1, date: '2026-09-15', summa: 500, optype: 'refund' },
        { id: 3, userId: 1, date: '2026-09-15', summa: 700, optype: 'debit' },
      ],
    },
    expected: [
      { resource: 'users', id: '1', type: 'customer' },
      {
        resource: 'joins',
        id: '300',
        type: 'booking',
        amountMinor: 600_000,
        status: '2',
        customer: '1',
      },
      {
        resource: 'payments',
        id: '1',
        type: 'payment',
        amountMinor: 199_000,
        confirmed: true,
        direction: 'incoming',
        customer: '1',
      },
      { resource: 'payments', id: '2', type: 'payment', amountMinor: 50_000, direction: 'refund' },
    ],
    auth: (r) => expect(r.headers['x-access-token']).toBe('exchanged-token'),
  },
  sqns: {
    values: {
      server: 'crm3.sqns.ru',
      accessToken: 'sqns-fixture-token',
      currency: 'RUB',
    },
    envelope: { meta: { page: 1, lastPage: 1, maxPerPage: 100, total: 2 } },
    records: {
      clients: [{ id: 55, name: 'Смирнова Анна Петровна', phone: '+79990000000', visitsCount: 3 }],
      visits: [
        {
          id: 123,
          clientId: 55,
          clientData: { id: 55, name: 'Смирнова Анна Петровна' },
          totalCost: '3500',
          totalPrice: '4000',
          attendance: 1,
          deleted: false,
          create_date: '2026-09-01 10:00:00',
          update_date: '2026-09-02 12:00:00',
        },
        {
          id: 124,
          clientId: 55,
          totalCost: '1200',
          attendance: -1,
          deleted: true,
          create_date: '2026-09-03 10:00:00',
          update_date: '2026-09-03 10:00:00',
        },
      ],
    },
    expected: [
      { resource: 'clients', id: '55', type: 'customer' },
      {
        resource: 'visits',
        id: '123',
        type: 'booking',
        amountMinor: 350_000,
        currency: 'RUB',
        status: '1',
        customer: '55',
      },
    ],
    auth: (r) => {
      expect(r.url.origin).toBe('https://crm3.sqns.ru')
      expect(r.headers['authorization']).toBe('Bearer sqns-fixture-token')
      expect(r.url.searchParams.toString()).not.toContain('sqns-fixture-token')
    },
  },
  renovatio: {
    values: {
      apiKey: 'rn-key',
      baseUrl: 'https://app.rnova.org',
      clinicId: '4',
      currency: 'RUB',
      timezone: '+03:00',
    },
    envelope: { error: 0 },
    records: {
      appointments: [
        {
          __day: '10.09.2026',
          id: 47338,
          time_start: '10.09.2026 12:45',
          clinic_id: 4,
          doctor_id: 30,
          patient_id: 42011,
          patient_name: 'Исмаилова Хадижа Билаловна',
          date_created: '09.09.2026 12:53',
          date_updated: '10.09.2026 10:57',
          status: 'upcoming',
          sum_value: 2220,
        },
      ],
    },
    expected: [
      {
        resource: 'appointments',
        id: '47338',
        type: 'booking',
        amountMinor: 222_000,
        currency: 'RUB',
        status: 'upcoming',
        occurredAt: '2026-09-09T09:53:00.000Z',
      },
    ],
    auth: (r) => {
      expect(r.url.toString()).toBe('https://app.rnova.org/api/public/getAppointments')
      expect(r.method).toBe('POST')
      expect(r.body).toMatchObject({ api_key: 'rn-key', clinic_id: '4' })
      expect(r.headers['authorization']).toBeUndefined()
    },
  },
  planfix: {
    values: { account: 'acme', token: 'pf' },
    envelope: { result: 'success' },
    records: {
      tasks: [
        {
          id: 5,
          name: 'Сделка',
          status: { id: 3, name: 'Выполненная' },
          dateTime: { datetime: '2026-09-02T10:00Z' },
          counterparty: { id: 1 },
        },
        {
          id: 6,
          name: 'Сделка 2',
          status: { id: 1, name: 'Новая' },
          dateTime: { datetime: '2026-09-03T10:00Z' },
        },
      ],
      contacts: [
        {
          id: 1,
          name: 'Ivan',
          createdDate: { datetime: '2026-08-01T00:00Z' },
          dateOfLastUpdate: { datetime: '2026-08-10T14:16Z' },
        },
      ],
    },
    expected: [
      {
        resource: 'tasks',
        id: '5',
        type: 'opportunity',
        amountMinor: null,
        status: 'Выполненная',
        customer: '1',
      },
      { resource: 'tasks', id: '6', type: 'opportunity', status: 'Новая' },
      { resource: 'contacts', id: '1', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.host).toBe('acme.planfix.ru')
      expect(r.method).toBe('POST')
      expect(r.body).toMatchObject({ offset: 0, pageSize: 1 })
    },
  },
  insales: {
    values: { shop: 'myshop.myinsales.ru', identifier: 'app', password: 'pw', currency: 'RUB' },
    records: {
      orders: [
        {
          id: 7001,
          number: 1001,
          created_at: '2026-09-04T10:00:00.000+03:00',
          updated_at: '2026-09-05T10:00:00.000+03:00',
          total_price: '3500.0',
          fulfillment_status: 'delivered',
          financial_status: 'paid',
          client: { id: 9 },
        },
        {
          id: 7002,
          number: 1002,
          created_at: '2026-09-06T10:00:00.000+03:00',
          updated_at: '2026-09-06T10:00:00.000+03:00',
          total_price: '800.0',
          fulfillment_status: 'new',
          financial_status: 'pending',
          client: { id: 9 },
        },
      ],
      clients: [
        {
          id: 9,
          name: 'Мария',
          created_at: '2026-08-01T10:00:00.000+03:00',
          updated_at: '2026-08-01T10:00:00.000+03:00',
        },
      ],
    },
    expected: [
      {
        resource: 'orders',
        id: '7001',
        type: 'order',
        amountMinor: 350_000,
        status: 'delivered',
        customer: '9',
      },
      { resource: 'orders', id: '7002', type: 'order', amountMinor: 80_000, status: 'new' },
      {
        resource: 'paid_orders',
        id: '7001',
        type: 'payment',
        amountMinor: 350_000,
        confirmed: true,
      },
      { resource: 'clients', id: '9', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe(`Basic ${Buffer.from('app:pw').toString('base64')}`)
      expect(r.url.searchParams.get('updated_since')).toBe(HISTORY_FROM)
    },
  },
  ozon: {
    values: { clientId: '777', apiKey: 'ozon-key-1' },
    records: {
      fbs_postings: [
        {
          posting_number: '05708065-0029-1',
          order_id: 680420041,
          status: 'delivered',
          in_process_at: '2026-09-02T09:00:00Z',
          products: [{ price: '1390.000000', quantity: 1 }],
        },
        {
          posting_number: '05708065-0030-1',
          order_id: 680420042,
          status: 'cancelled',
          in_process_at: '2026-09-03T09:00:00Z',
          products: [],
        },
      ],
      fbo_postings: [
        {
          posting_number: '16965409-0014-1',
          status: 'delivering',
          created_at: '2026-09-04T09:00:00Z',
        },
      ],
    },
    envelope: { result: { has_next: false } },
    expected: [
      {
        resource: 'fbs_postings',
        id: '05708065-0029-1',
        type: 'order',
        amountMinor: null,
        status: 'delivered',
      },
      { resource: 'fbs_postings', id: '05708065-0030-1', type: 'order', status: 'cancelled' },
      { resource: 'fbo_postings', id: '16965409-0014-1', type: 'order', status: 'delivering' },
    ],
    auth: (r) => {
      expect(r.headers['Api-Key']).toBe('ozon-key-1')
      expect(r.headers['Client-Id']).toBe('777')
      expect(r.body).toMatchObject({
        filter: { since: HISTORY_FROM, to: NOW.toISOString() },
        offset: 0,
      })
    },
  },
  wildberries: {
    values: { token: 'wb-jwt' },
    records: {
      orders: [
        {
          id: 13833711,
          rid: 'f884001e44e511edb8780242ac120002',
          createdAt: '2026-09-20T07:56:16Z',
          price: 1014,
          convertedPrice: 28322,
          currencyCode: 643,
        },
        {
          id: 13833712,
          createdAt: '2026-09-21T07:56:16Z',
          price: 500,
          convertedPrice: 50000,
          currencyCode: 643,
        },
      ],
    },
    expected: [
      { resource: 'orders', id: '13833711', type: 'order', amountMinor: 28_322, currency: 'RUB' },
      { resource: 'orders', id: '13833712', type: 'order', amountMinor: 50_000 },
    ],
    auth: (r) => {
      expect(r.headers['Authorization']).toBe('wb-jwt')
      expect(r.url.searchParams.get('next')).toBe('0')
      // Look-back clamped to 30 days before NOW, as Unix seconds.
      expect(r.url.searchParams.get('dateFrom')).toBe(
        String(Date.parse('2026-09-01T12:00:00Z') / 1000),
      )
    },
  },
  yookassa: {
    values: { shopId: '54321', secretKey: 'live_x' },
    envelope: { type: 'list' },
    records: {
      payments: [
        {
          id: '22e12f66-000f-5000-8000-18db351245c7',
          status: 'succeeded',
          paid: true,
          amount: { value: '2.00', currency: 'RUB' },
          created_at: '2026-09-18T10:51:18.139Z',
        },
        {
          id: '22e12f66-000f-5000-8000-18db351245c8',
          status: 'canceled',
          paid: false,
          amount: { value: '10.00', currency: 'RUB' },
          created_at: '2026-09-18T11:00:00.000Z',
        },
      ],
      refunds: [
        {
          id: '216749f7-0016-50be-b000-078d43a63ae4',
          payment_id: '22e12f66-000f-5000-8000-18db351245c7',
          status: 'succeeded',
          amount: { value: '1.00', currency: 'RUB' },
          created_at: '2026-09-19T10:00:00.000Z',
        },
      ],
    },
    expected: [
      {
        resource: 'payments',
        id: '22e12f66-000f-5000-8000-18db351245c7',
        type: 'payment',
        amountMinor: 200,
        currency: 'RUB',
        confirmed: true,
        direction: 'incoming',
      },
      {
        resource: 'payments',
        id: '22e12f66-000f-5000-8000-18db351245c8',
        type: 'payment',
        amountMinor: 1_000,
        confirmed: false,
      },
      {
        resource: 'refunds',
        id: '216749f7-0016-50be-b000-078d43a63ae4',
        type: 'payment',
        amountMinor: 100,
        direction: 'refund',
        confirmed: true,
      },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe(
        `Basic ${Buffer.from('54321:live_x').toString('base64')}`,
      )
      expect(r.url.searchParams.get('created_at.gte')).toBe(HISTORY_FROM)
    },
  },
  cloudpayments: {
    values: { publicId: 'pk_1', apiSecret: 'sec' },
    envelope: { Success: true, Message: null },
    records: {
      transactions: [
        {
          TransactionId: 504,
          Amount: 10.0,
          Currency: 'RUB',
          Status: 'Completed',
          CreatedDateIso: '2026-09-09T11:24:25',
          AccountId: 'u1',
          InvoiceId: '1234567',
        },
        {
          TransactionId: 505,
          Amount: 99.5,
          Currency: 'RUB',
          Status: 'Declined',
          CreatedDateIso: '2026-09-10T11:24:25',
        },
      ],
    },
    expected: [
      {
        resource: 'transactions',
        id: '504',
        type: 'payment',
        amountMinor: 1_000,
        confirmed: true,
        occurredAt: '2026-09-09T11:24:25.000Z',
      },
      {
        resource: 'transactions',
        id: '505',
        type: 'payment',
        amountMinor: 9_950,
        confirmed: false,
      },
    ],
    auth: (r) => {
      expect(r.method).toBe('POST')
      expect(r.body).toMatchObject({ PageNumber: 1, CreatedDateGte: HISTORY_FROM, TimeZone: 'UTC' })
    },
  },
  tbank: {
    values: { accountNumber: '40702810110000000001', token: 'tbank-tok-1', currency: 'RUB' },
    records: {
      credits: [
        {
          operationId: 'op-1',
          operationDate: '2026-09-12T10:00:00Z',
          typeOfOperation: 'Credit',
          operationAmount: 15000.5,
          operationCurrencyDigitalCode: '643',
          payPurpose: 'Возмещение по эквайрингу',
        },
        {
          operationId: 'op-2',
          operationDate: '2026-09-12T11:00:00Z',
          typeOfOperation: 'Debit',
          operationAmount: 900,
        },
        {
          operationId: 'op-3',
          operationDate: '2026-09-13T10:00:00Z',
          typeOfOperation: 'Credit',
          operationAmount: 100,
        },
      ],
    },
    expected: [
      { resource: 'credits', id: 'op-1', type: 'payment', amountMinor: 1_500_050, confirmed: true },
      { resource: 'credits', id: 'op-3', type: 'payment', amountMinor: 10_000, confirmed: true },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe('Bearer tbank-tok-1')
      expect(r.url.searchParams.get('accountNumber')).toBe('40702810110000000001')
      expect(r.url.searchParams.get('to')).toBe(NOW.toISOString())
      expect(r.url.searchParams.get('from')).toBe(HISTORY_FROM)
      expect(r.url.searchParams.get('operationStatus')).toBe('Transaction')
    },
  },
  ecwid: {
    values: { storeId: '1003', token: 'secret_abc', currency: 'USD' },
    envelope: { total: 2, count: 1, offset: 0, limit: 1 },
    records: {
      orders: [
        {
          id: 'XJ12H',
          orderNumber: 1,
          total: 25.5,
          paymentStatus: 'PAID',
          fulfillmentStatus: 'DELIVERED',
          createTimestamp: 1789900000,
          updateTimestamp: 1789900100,
          customerId: 77,
        },
        {
          id: 'XJ12J',
          orderNumber: 2,
          total: 10,
          paymentStatus: 'AWAITING_PAYMENT',
          fulfillmentStatus: 'AWAITING_PROCESSING',
          createTimestamp: 1789990000,
          updateTimestamp: 1789990000,
        },
      ],
      customers: [{ id: 77, name: 'Jane', registered: '2026-08-01 10:00:00 +0000' }],
    },
    expected: [
      {
        resource: 'orders',
        id: 'XJ12H',
        type: 'order',
        amountMinor: 2_550,
        currency: 'USD',
        status: 'DELIVERED',
        customer: '77',
      },
      { resource: 'orders', id: 'XJ12J', type: 'order', amountMinor: 1_000 },
      {
        resource: 'paid_orders',
        id: 'XJ12H',
        type: 'payment',
        amountMinor: 2_550,
        confirmed: true,
      },
      { resource: 'customers', id: '77', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/api/v3/1003/orders')
      expect(r.url.searchParams.get('updatedFrom')).toBe(String(Date.parse(HISTORY_FROM) / 1000))
    },
  },
  iiko: {
    values: {
      apiLogin: 'login-1',
      organizationId: '7bc05553-4b68-44e8-b7bc-37be63c6d9e9',
      currency: 'RUB',
      timezone: '+03:00',
    },
    envelope: { correlationId: 'c1', maxRevision: 1 },
    records: {
      deliveries: [
        {
          id: 'aa1',
          organizationId: '7bc05553-4b68-44e8-b7bc-37be63c6d9e9',
          creationStatus: 'Success',
          order: { sum: 1290.5, status: 'Closed', whenCreated: '2026-09-15 19:00:00.123' },
        },
        {
          id: 'aa2',
          creationStatus: 'Success',
          order: { sum: 450, status: 'Cancelled', whenCreated: '2026-09-16 12:00:00.000' },
        },
      ],
    },
    expected: [
      {
        resource: 'deliveries',
        id: 'aa1',
        type: 'order',
        amountMinor: 129_050,
        status: 'Closed',
        occurredAt: '2026-09-15T16:00:00.123Z',
      },
      {
        resource: 'deliveries',
        id: 'aa2',
        type: 'order',
        amountMinor: 45_000,
        status: 'Cancelled',
      },
    ],
    auth: (r) => {
      expect(r.headers['Authorization']).toBe('Bearer exchanged-token')
      expect(r.body).toMatchObject({
        deliveryDateFrom: '2026-07-01 03:00:00.000',
        organizationIds: ['7bc05553-4b68-44e8-b7bc-37be63c6d9e9'],
      })
    },
  },
  roistat: {
    values: { projectId: '12345', apiKey: 'roistat-key-1', currency: 'RUB' },
    envelope: { status: 'success', total: 2 },
    records: {
      orders: [
        {
          id: '1001',
          source_type: 'yandex',
          creation_date: '2026-09-01T10:00:00+0000',
          update_date: '2026-09-02T10:00:00+0000',
          revenue: 5000,
          cost: 1000,
          status: { type: 'paid', name: 'Оплачен' },
        },
        {
          id: '1002',
          creation_date: '2026-09-03T10:00:00+0000',
          update_date: '2026-09-03T10:00:00+0000',
          revenue: 0,
          status: { type: 'progress', name: 'В работе' },
        },
      ],
    },
    expected: [
      { resource: 'orders', id: '1001', type: 'order', amountMinor: 500_000, status: 'paid' },
      { resource: 'orders', id: '1002', type: 'order', amountMinor: 0, status: 'progress' },
    ],
    auth: (r) => {
      expect(r.headers['Api-key']).toBe('roistat-key-1')
      expect(r.url.searchParams.get('project')).toBe('12345')
    },
  },
  calltouch: {
    values: { siteId: '2214', token: 'ct-token-45', timezone: '+03:00' },
    envelope: { page: 1, pageTotal: 2, pageSize: 1, recordsTotal: 2 },
    records: {
      calls: [
        {
          callId: 1001,
          date: '14/09/2026 12:00:00',
          duration: 63,
          successful: true,
          uniqueCall: true,
          utmSource: 'yandex',
        },
        {
          callId: 1002,
          date: '15/09/2026 09:30:00',
          duration: 0,
          successful: false,
          uniqueCall: false,
        },
      ],
    },
    expected: [
      {
        resource: 'calls',
        id: '1001',
        type: 'lead',
        status: 'true',
        occurredAt: '2026-09-14T09:00:00.000Z',
      },
      { resource: 'calls', id: '1002', type: 'lead', status: 'false' },
    ],
    auth: (r) => {
      expect(r.url.searchParams.get('clientApiId')).toBe('ct-token-45')
      expect(r.url.searchParams.get('dateFrom')).toBe('01/07/2026')
      expect(r.url.searchParams.get('dateTo')).toBe('01/10/2026')
    },
  },
  yandex_metrica: {
    values: { counterId: '44147844', token: 'y0_AQ', currency: 'RUB' },
    envelope: { total_rows: 2, sampled: false, totals: [0] },
    records: {
      purchases: [
        { dimensions: [{ name: 'ORDER-17' }, { name: '2026-09-20' }], metrics: [3490.0] },
        { dimensions: [{ name: 'ORDER-18' }, { name: '2026-09-21' }], metrics: [100.25] },
      ],
    },
    expected: [
      {
        resource: 'purchases',
        id: 'ORDER-17',
        type: 'order',
        amountMinor: 349_000,
        occurredAt: '2026-09-20T00:00:00.000Z',
      },
      { resource: 'purchases', id: 'ORDER-18', type: 'order', amountMinor: 10_025 },
    ],
    auth: (r) => {
      expect(r.headers['Authorization']).toBe('OAuth y0_AQ')
      expect(r.url.searchParams.get('offset')).toBe('1')
      expect(r.url.searchParams.get('date1')).toBe('2026-07-01')
    },
  },
  yandex_market: {
    values: { businessId: '9001', apiKey: 'ACMA:abc' },
    records: {
      orders: [
        {
          orderId: 51,
          campaignId: 1,
          status: 'DELIVERED',
          creationDate: '2026-09-25T14:30:30+03:00',
          updateDate: '2026-09-26T14:30:30+03:00',
          prices: { payment: { value: 1500.5, currencyId: 'RUR' } },
        },
        {
          orderId: 52,
          campaignId: 1,
          status: 'CANCELLED',
          creationDate: '2026-09-27T14:30:30+03:00',
          updateDate: '2026-09-27T14:30:30+03:00',
          prices: { payment: { value: 10, currencyId: 'RUR' } },
        },
      ],
    },
    expected: [
      {
        resource: 'orders',
        id: '51',
        type: 'order',
        amountMinor: 150_050,
        currency: 'RUB',
        status: 'DELIVERED',
      },
      { resource: 'orders', id: '52', type: 'order', amountMinor: 1_000, status: 'CANCELLED' },
    ],
    auth: (r) => {
      expect(r.headers['Api-Key']).toBe('ACMA:abc')
      expect(r.url.pathname).toBe('/v1/businesses/9001/orders')
      expect(r.body).toEqual({
        dates: { updateDateFrom: '2026-09-01T12:00:00.000Z', updateDateTo: NOW.toISOString() },
      })
    },
  },
  uis: {
    values: { token: 'uis-access', timezone: '+03:00' },
    envelope: { jsonrpc: '2.0', id: 'aera', result: { metadata: { total_items: 2 } } },
    records: {
      calls: [
        { id: 9001, start_time: '2026-09-10 10:00:00', is_lost: false, communication_id: 1 },
        { id: 9002, start_time: '2026-09-10 11:00:00', is_lost: true, communication_id: 2 },
      ],
    },
    expected: [
      {
        resource: 'calls',
        id: '9001',
        type: 'lead',
        status: 'false',
        occurredAt: '2026-09-10T07:00:00.000Z',
      },
      { resource: 'calls', id: '9002', type: 'lead', status: 'true' },
    ],
    auth: (r) => {
      expect(r.body).toMatchObject({
        method: 'get.calls_report',
        params: {
          access_token: 'uis-access',
          date_from: '2026-07-03 15:00:00',
          limit: 1,
          offset: 0,
        },
      })
      expect(r.headers['authorization']).toBeUndefined()
    },
  },
  // Reports service example "clicks and cost" (yandex.com/dev/direct/doc/en/example), TSV with
  // skipReportHeader / skipReportSummary: header row, then one row per campaign per day.
  'yandex-direct': {
    values: { token: 'y0_direct-token', currency: 'RUB', utmCampaign: 'id' },
    records: {
      campaign_days: [
        {
          Date: d('01'),
          CampaignId: '10002',
          CampaignName: 'Поиск',
          Impressions: '120',
          Clicks: '6',
          Cost: '90.20',
        },
        {
          Date: d('01'),
          CampaignId: '10007',
          CampaignName: 'РСЯ',
          Impressions: '30000',
          Clicks: '397',
          Cost: '1496.50',
        },
      ],
    },
    expected: [
      {
        resource: 'campaign_days',
        id: `${d('01')}:10002`,
        type: 'marketing_performance',
        amountMinor: 9_020,
        currency: 'RUB',
        campaign: '10002',
        occurredAt: '2026-09-01T00:00:00.000Z',
      },
      {
        resource: 'campaign_days',
        id: `${d('01')}:10007`,
        type: 'marketing_performance',
        amountMinor: 149_650,
        campaign: '10007',
      },
    ],
    auth: (r) => {
      expect(r.method).toBe('POST')
      expect(r.url.toString()).toBe('https://api.direct.yandex.com/json/v501/reports')
      expect(r.headers['authorization']).toBe('Bearer y0_direct-token')
      expect(r.headers['returnMoneyInMicros']).toBe('false')
      expect(r.headers['skipReportHeader']).toBe('true')
      expect(r.headers['skipReportSummary']).toBe('true')
      expect(r.headers['Client-Login']).toBeUndefined()
      expect(r.body).toMatchObject({
        params: {
          SelectionCriteria: { DateFrom: '2026-07-01', DateTo: '2026-10-01' },
          ReportName: 'AERA 2026-07-01 2026-10-01',
          ReportType: 'CAMPAIGN_PERFORMANCE_REPORT',
          DateRangeType: 'CUSTOM_DATE',
          Format: 'TSV',
          IncludeVAT: 'YES',
        },
      })
    },
  },
  // v3 statistics example (ads.vk.ru/en/doc/api/info/Statistics): per-object totals of the
  // requested period; AERA asks one day at a time.
  'vk-ads': {
    values: { currency: 'RUB' },
    envelope: { total: { base: {} }, limit: 1, offset: 0, count: 1 },
    records: {
      campaign_days: [
        {
          __day: d('10'),
          id: 857683,
          user_id: 55555,
          total: { base: { shows: 75881, clicks: 270, goals: 0, spent: '23328.92' } },
        },
        {
          __day: d('10'),
          id: 857690,
          user_id: 55555,
          total: { base: { shows: 1000, clicks: 3, goals: 0, spent: '0' } },
        },
        {
          __day: d('11'),
          id: 857683,
          user_id: 55555,
          total: { base: { shows: 500, clicks: 1, goals: 0, spent: '150.5' } },
        },
      ],
    },
    expected: [
      {
        resource: 'campaign_days',
        id: `857683:${d('10')}`,
        type: 'marketing_performance',
        amountMinor: 2_332_892,
        currency: 'RUB',
        campaign: '857683',
        occurredAt: '2026-09-10T00:00:00.000Z',
      },
      {
        resource: 'campaign_days',
        id: `857690:${d('10')}`,
        type: 'marketing_performance',
        amountMinor: 0,
      },
      {
        resource: 'campaign_days',
        id: `857683:${d('11')}`,
        type: 'marketing_performance',
        amountMinor: 15_050,
      },
    ],
    auth: (r) => {
      expect(r.url.origin + r.url.pathname).toBe(
        'https://ads.vk.com/api/v3/statistics/campaigns/day.json',
      )
      expect(r.headers['authorization']).toBe('Bearer oauth-access-token')
      expect(r.url.searchParams.get('date_from')).toBe('2026-07-01')
      expect(r.url.searchParams.get('date_to')).toBe('2026-07-01')
      expect(r.url.searchParams.get('fields')).toBe('base')
    },
  },
}

describePresetFixtures('RU api presets', RU_PRESETS, RU_FIXTURES)

it('rejects missing and malformed values without echoing secrets', () => {
  const preset = presetById('bitrix24')!
  expect(() => compilePreset(preset, { portal: 'acme.bitrix24.ru' })).toThrow()
  try {
    compilePreset(preset, { portal: 'acme.bitrix24.ru', webhook: '../../admin' })
    expect.unreachable()
  } catch (error) {
    expect((error as { errors: Record<string, string> }).errors).toEqual({
      webhook: 'INVALID_VALUE',
    })
    expect(String(error)).not.toContain('admin')
  }
  expect(() =>
    compilePreset(presetById('onec_odata')!, { baseUrl: 'ftp://x', username: 'a', password: 'b' }),
  ).toThrow()
})

it('Yandex Metrica by consent: oauth2 with the `OAuth` scheme Metrica expects, no token field', () => {
  const preset = presetById('yandex_metrica')!
  const compiled = compileOAuthPreset(preset, { counterId: '12345', currency: 'RUB' })
  expect(compiled.config.auth).toEqual({
    kind: 'oauth2',
    client: 'yandex_metrica',
    scheme: 'OAuth',
  })
  expect(compiled.secrets).toEqual({})
  expect(compiled.config.resources[0]?.query?.['metrics']).toBe('ym:s:ecommerceRevenue')
  expect(compiled.config.resources[0]?.maxLookbackDays).toBe(365)
  expect(compiled.config.resources[0]?.query?.['dimensions']).toBe('ym:s:purchaseID,ym:s:date')
  expect(
    compileOAuthPreset(preset, { counterId: '12345', currency: 'USD' }).config.resources[0]
      ?.query?.['metrics'],
  ).toBe('ym:s:ecommerceRevenue')
})

it('MoySklad: a custom order state resolves through its stateType', async () => {
  const preset = RU_PRESETS.find((p) => p.id === 'moysklad')!
  const compiled = compilePreset(preset, { token: 't', currency: 'RUB' })
  const map = compiled.statusMaps.order
  expect(mappedState(map, 'Собран ОПЛАЧЕН', 'Regular')).toBe('committed')
  expect(mappedState(map, 'Возврат покупателя', 'Unsuccessful')).toBe('cancelled')
  expect(mappedState(map, 'Выдан', 'Successful')).toBe('completed')
  // An exact name still wins over its class; no class and no name stays unmapped.
  expect(mappedState(map, 'Новый', 'Regular')).toBe('created')
  expect(mappedState(map, 'Собран ОПЛАЧЕН')).toBeUndefined()
  const order = { id: 'o', state: { name: 'Собран ОПЛАЧЕН', stateType: 'Regular' } }
  const resource = compiled.config.resources.find((r) => r.key === 'orders')!
  const item = extractRecord(order, resource, compiled.fieldMaps['orders']!, '+03:00')
  expect(item.payload['status']).toBe('Собран ОПЛАЧЕН')
  expect(item.payload['status_class']).toBe('Regular')
})

it('MoySklad: an incoming payment links to the order it pays', () => {
  const preset = RU_PRESETS.find((p) => p.id === 'moysklad')!
  const compiled = compilePreset(preset, { token: 't', currency: 'RUB' })
  const resource = compiled.config.resources.find((r) => r.key === 'payments')!
  const map = compiled.fieldMaps['payments']!
  const order =
    'https://api.moysklad.ru/api/remap/1.2/entity/customerorder/7c1d4b2e-0000-11ef-0a80-1234567890ab'
  const linked = extractRecord(
    {
      id: 'p-1',
      sum: 406000,
      applicable: true,
      agent: { id: 'cp-1' },
      operations: [{ meta: { href: order, type: 'customerorder' }, linkedSum: 406000 }],
    },
    resource,
    map,
    '+03:00',
  )
  expect(linked.payload['outcome_id']).toBe('7c1d4b2e-0000-11ef-0a80-1234567890ab')
  expect(linked.payload['outcome_type']).toBe('orders')
  // A payment for an invoice or a shipment is not a customer order; no link is better than a wrong one.
  const invoice = extractRecord(
    {
      id: 'p-2',
      sum: 1000,
      applicable: true,
      operations: [
        { meta: { href: order.replace('customerorder', 'invoiceout'), type: 'invoiceout' } },
      ],
    },
    resource,
    map,
    '+03:00',
  )
  expect(invoice.payload['outcome_id']).toBeUndefined()
  const bare = extractRecord({ id: 'p-3', sum: 1000, applicable: true }, resource, map, '+03:00')
  expect(bare.payload['outcome_id']).toBeUndefined()
})

it('SQNS crm3 API uses only a vault-stored manual Auth token for read-only projections', () => {
  const preset = presetById('sqns')!
  const compiled = compilePreset(preset, {
    server: 'crm3.sqns.ru',
    accessToken: 'only-for-fixture',
    currency: 'RUB',
  })
  expect(compiled.config.baseUrl).toBe('https://crm3.sqns.ru/api/v2')
  expect(compiled.config.auth).toEqual({ kind: 'bearer' })
  expect(compiled.secrets).toEqual({ token: 'only-for-fixture' })
  expect(JSON.stringify(compiled.config)).not.toContain('only-for-fixture')
  expect(preset.fields.some((f) => f.key === 'email' || f.key === 'password')).toBe(false)
  expect(compiled.fieldMaps['clients']).not.toHaveProperty('label')
  expect(compiled.fieldMaps['visits']).not.toHaveProperty('label')
  expect(compiled.fieldMaps).not.toHaveProperty('payments')
  expect(compiled.config.resources.map((r) => r.key)).toEqual(['clients', 'visits'])
  expect(publicPreset(preset, 'ru').notes).toContain('не сам API Key')
  expect(() => compilePreset(preset, {
    server: 'app3.sqns.ru',
    accessToken: 'only-for-fixture',
    currency: 'RUB',
  })).toThrow() // app3 is login UI, not a documented Swagger API server
  expect(compilePreset(preset, {
    server: 'crm2.sqns.ru',
    accessToken: 'only-for-fixture',
    currency: 'RUB',
  }).config.baseUrl).toBe('https://crm2.sqns.ru/api/v2')
  expect(() =>
    compilePreset(preset, {
      server: 'app3.sqns.ru',
      email: 'operator@example.test',
      password: 'old-secret',
      currency: 'RUB',
    }),
  ).toThrow()
})

it('T-Bank first statement request includes a UTC from and confirmed-only filter', () => {
  const preset = presetById('tbank')
  expect(preset).toBeDefined()
  const { config } = compilePreset(preset!, {
    accountNumber: '40702810110000000001', token: 'fixture-only', currency: 'RUB',
  })
  expect(config.resources).toHaveLength(1)
  expect(config.resources[0]).toMatchObject({
    path: '/api/v1/statement',
    updatedSinceParam: 'from',
    query: {
      accountNumber: '40702810110000000001',
      from: '2023-06-01T00:00:00Z',
      operationStatus: 'Transaction',
      withBalances: 'false',
    },
    recordFilter: { path: 'typeOfOperation', values: ['Credit'] },
  })
})
