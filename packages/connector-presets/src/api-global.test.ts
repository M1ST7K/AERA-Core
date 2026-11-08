import { expect, it } from 'vitest'
import { compileOAuthPreset, discoverPresetValues } from './compile'
import { GLOBAL_PRESETS } from './global'
import { presetById } from './index'
import { describePresetFixtures, HISTORY_FROM, NOW, type Fixture } from './testing'

const t = (day: string) => `2026-09-${day}T10:00:00Z`
const unix = (day: string) => Date.parse(t(day)) / 1000

const GLOBAL_FIXTURES: Record<string, Fixture> = {
  hubspot: {
    values: { token: 'pat-na1-1111', currency: 'USD' },
    records: {
      deals: [
        {
          id: '512',
          properties: {
            dealname: 'Big deal',
            amount: '1500.5',
            dealstage: 'closedwon',
            pipeline: 'default',
          },
          createdAt: t('01'),
          updatedAt: t('02'),
          archived: false,
        },
        {
          id: '513',
          properties: { dealname: 'Open', amount: null, dealstage: 'appointmentscheduled' },
          createdAt: t('03'),
          updatedAt: t('03'),
        },
      ],
      contacts: [
        {
          id: '51',
          properties: { firstname: 'Ann', lastname: 'Lee' },
          createdAt: t('01'),
          updatedAt: t('01'),
        },
      ],
    },
    expected: [
      {
        resource: 'deals',
        id: '512',
        type: 'opportunity',
        amountMinor: 150_050,
        currency: 'USD',
        status: 'closedwon',
      },
      {
        resource: 'deals',
        id: '513',
        type: 'opportunity',
        amountMinor: null,
        status: 'appointmentscheduled',
      },
      { resource: 'contacts', id: '51', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe('Bearer pat-na1-1111')
      expect(r.url.searchParams.get('properties')).toContain('amount')
    },
  },
  pipedrive: {
    values: { company: 'acme', apiToken: 'pd-token-1' },
    envelope: { success: true },
    records: {
      deals: [
        {
          id: 1,
          title: 'Deal',
          value: 5000,
          currency: 'EUR',
          status: 'won',
          person_id: 7,
          add_time: t('01'),
          update_time: t('02'),
        },
        {
          id: 2,
          title: 'Deal 2',
          value: 0,
          currency: 'EUR',
          status: 'open',
          person_id: null,
          add_time: t('03'),
          update_time: t('03'),
        },
      ],
      persons: [{ id: 7, name: 'Bob', add_time: t('01'), update_time: t('01') }],
    },
    expected: [
      {
        resource: 'deals',
        id: '1',
        type: 'opportunity',
        label: 'Deal',
        amountMinor: 500_000,
        currency: 'EUR',
        status: 'won',
        customer: '7',
      },
      { resource: 'deals', id: '2', type: 'opportunity', amountMinor: 0, status: 'open' },
      { resource: 'persons', id: '7', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.host).toBe('acme.pipedrive.com')
      expect(r.headers['x-api-token']).toBe('pd-token-1')
      expect(r.url.searchParams.get('updated_since')).toBe(HISTORY_FROM)
    },
  },
  freshsales: {
    values: { domain: 'acme', apiKey: 'fs-key-1', viewId: '31', currency: 'USD' },
    envelope: { meta: { total_pages: 2 } },
    records: {
      deals: [
        {
          id: 1,
          name: 'Sample deal',
          amount: '2000.0',
          deal_stage_id: 4,
          created_at: '2026-09-01T10:00:00+05:30',
          updated_at: '2026-09-02T10:00:00+05:30',
        },
        {
          id: 2,
          name: 'Deal 2',
          amount: '10.0',
          deal_stage_id: 1,
          created_at: '2026-09-03T10:00:00+05:30',
          updated_at: '2026-09-03T10:00:00+05:30',
        },
      ],
    },
    expected: [
      {
        resource: 'deals',
        id: '1',
        type: 'opportunity',
        amountMinor: 200_000,
        status: '4',
        occurredAt: '2026-09-01T04:30:00.000Z',
      },
      { resource: 'deals', id: '2', type: 'opportunity', amountMinor: 1_000, status: '1' },
    ],
    auth: (r) => {
      expect(r.headers['Authorization']).toBe('Token token=fs-key-1')
      expect(r.url.toString()).toContain(
        'https://acme.myfreshworks.com/crm/sales/api/deals/view/31',
      )
    },
  },
  monday_crm: {
    values: { token: 'eyJmonday', boardId: '1234567890', currency: 'USD' },
    envelope: { account_id: 1 },
    records: {
      deals: [
        {
          id: '111',
          name: 'Acme deal',
          created_at: t('01'),
          updated_at: t('02'),
          value: [{ text: '12000' }],
          stage: [{ text: 'Won' }],
        },
        {
          id: '112',
          name: 'Lead',
          created_at: t('03'),
          updated_at: t('03'),
          value: [{ text: '' }],
          stage: [{ text: 'New' }],
        },
      ],
    },
    expected: [
      { resource: 'deals', id: '111', type: 'opportunity', amountMinor: 1_200_000, status: 'Won' },
      { resource: 'deals', id: '112', type: 'opportunity', amountMinor: null, status: 'New' },
    ],
    auth: (r) => {
      expect(r.headers['Authorization']).toBe('eyJmonday')
      expect(r.body).toMatchObject({
        variables: {
          board: ['1234567890'],
          limit: 1,
          value: ['deal_value'],
          stage: ['deal_stage'],
        },
      })
      expect((r.body!['variables'] as Record<string, unknown>)['cursor']).toBeUndefined()
    },
  },
  close: {
    values: { apiKey: 'api_close_1' },
    envelope: { has_more: false },
    records: {
      opportunities: [
        {
          id: 'oppo_1',
          lead_id: 'lead_1',
          value: 150000,
          value_currency: 'USD',
          status_type: 'won',
          date_created: '2026-09-01T10:00:00.000000+00:00',
          date_updated: '2026-09-02T10:00:00.000000+00:00',
        },
        {
          id: 'oppo_2',
          lead_id: 'lead_1',
          value: 0,
          value_currency: 'USD',
          status_type: 'active',
          date_created: '2026-09-03T10:00:00.000000+00:00',
          date_updated: '2026-09-03T10:00:00.000000+00:00',
        },
      ],
      leads: [
        {
          id: 'lead_1',
          display_name: 'Acme',
          date_created: '2026-08-01T10:00:00.000000+00:00',
          date_updated: '2026-08-01T10:00:00.000000+00:00',
        },
      ],
    },
    expected: [
      {
        resource: 'opportunities',
        id: 'oppo_1',
        type: 'opportunity',
        amountMinor: 150_000,
        currency: 'USD',
        status: 'won',
        customer: 'lead_1',
      },
      {
        resource: 'opportunities',
        id: 'oppo_2',
        type: 'opportunity',
        amountMinor: 0,
        status: 'active',
      },
      { resource: 'leads', id: 'lead_1', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe(
        `Basic ${Buffer.from('api_close_1:').toString('base64')}`,
      )
      expect(r.url.searchParams.get('_skip')).toBe('0')
    },
  },
  copper: {
    values: { apiKey: 'copper-key-1', email: 'owner@acme.com', currency: 'USD' },
    records: {
      opportunities: [
        {
          id: 2827698,
          name: 'Deal',
          company_id: 9607580,
          monetary_value: 2500,
          status: 'Won',
          date_created: unix('01'),
          date_modified: unix('02'),
        },
        {
          id: 2827699,
          name: 'Deal 2',
          company_id: null,
          monetary_value: null,
          status: 'Open',
          date_created: unix('03'),
          date_modified: unix('03'),
        },
      ],
      companies: [
        {
          id: 9607580,
          name: 'Dunder Mifflin',
          date_created: unix('01'),
          date_modified: unix('01'),
        },
      ],
    },
    expected: [
      {
        resource: 'opportunities',
        id: '2827698',
        type: 'opportunity',
        amountMinor: 250_000,
        status: 'Won',
        customer: '9607580',
        occurredAt: '2026-09-01T10:00:00.000Z',
      },
      {
        resource: 'opportunities',
        id: '2827699',
        type: 'opportunity',
        amountMinor: null,
        status: 'Open',
      },
      { resource: 'companies', id: '9607580', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['X-PW-AccessToken']).toBe('copper-key-1')
      expect(r.headers['X-PW-UserEmail']).toBe('owner@acme.com')
      expect(r.body).toMatchObject({ page_number: 1, page_size: 1 })
    },
  },
  keap: {
    values: { apiKey: 'KeapAK-1', currency: 'USD' },
    envelope: { count: 2 },
    records: {
      orders: [
        {
          id: 1,
          title: 'Order',
          total: 99.99,
          status: 'PAID',
          creation_date: t('01'),
          contact: { id: 5 },
        },
        {
          id: 2,
          title: 'Order 2',
          total: 10,
          status: 'UNPAID',
          creation_date: t('02'),
          contact: { id: 5 },
        },
      ],
      opportunities: [
        {
          id: 3,
          opportunity_title: 'Opp',
          stage: { name: 'Won' },
          date_created: t('01'),
          last_updated: t('02'),
          contact: { id: 5 },
        },
      ],
      contacts: [{ id: 5, given_name: 'Kim', date_created: t('01'), last_updated: t('01') }],
    },
    expected: [
      {
        resource: 'orders',
        id: '1',
        type: 'order',
        amountMinor: 9_999,
        status: 'PAID',
        customer: '5',
      },
      { resource: 'orders', id: '2', type: 'order', amountMinor: 1_000, status: 'UNPAID' },
      { resource: 'paid_orders', id: '1', type: 'payment', amountMinor: 9_999, confirmed: true },
      { resource: 'opportunities', id: '3', type: 'opportunity', amountMinor: null, status: 'Won' },
      { resource: 'contacts', id: '5', type: 'customer' },
    ],
    auth: (r) => expect(r.headers['X-Keap-API-Key']).toBe('KeapAK-1'),
  },
  zendesk_sell: {
    values: { token: 'zs-token-1' },
    envelope: { meta: { type: 'collection', links: {} } },
    records: {
      deals: [
        {
          data: {
            id: 1,
            name: 'Website Redesign',
            value: '1000.00',
            currency: 'USD',
            stage_id: 2,
            contact_id: 7,
            created_at: t('01'),
            updated_at: t('02'),
          },
          meta: { type: 'deal' },
        },
        {
          data: {
            id: 2,
            name: 'Deal',
            value: 25,
            currency: 'EUR',
            stage_id: 1,
            contact_id: null,
            created_at: t('03'),
            updated_at: t('03'),
          },
          meta: { type: 'deal' },
        },
      ],
      contacts: [
        {
          data: { id: 7, name: 'Mark', created_at: t('01'), updated_at: t('01') },
          meta: { type: 'contact' },
        },
      ],
    },
    expected: [
      {
        resource: 'deals',
        id: '1',
        type: 'opportunity',
        amountMinor: 100_000,
        currency: 'USD',
        status: '2',
        customer: '7',
      },
      { resource: 'deals', id: '2', type: 'opportunity', amountMinor: 2_500, currency: 'EUR' },
      { resource: 'contacts', id: '7', type: 'customer' },
    ],
    auth: (r) => expect(r.headers['authorization']).toBe('Bearer zs-token-1'),
  },
  odoo: {
    values: { baseUrl: 'https://acme.odoo.com', database: 'acme', uid: '2', apiKey: 'odoo-key-1' },
    envelope: { jsonrpc: '2.0', id: null },
    records: {
      sale_orders: [
        {
          id: 10,
          name: 'S00010',
          amount_total: 1150.0,
          currency_id: [1, 'EUR'],
          state: 'sale',
          date_order: '2026-09-01 10:00:00',
          write_date: '2026-09-02 10:00:00',
          partner_id: [7, 'Azure Interior'],
        },
        {
          id: 11,
          name: 'S00011',
          amount_total: 99.9,
          currency_id: [1, 'EUR'],
          state: 'draft',
          date_order: '2026-09-03 10:00:00',
          write_date: '2026-09-03 10:00:00',
          partner_id: [7, 'Azure Interior'],
        },
      ],
      payments: [
        {
          id: 3,
          amount: 1150.0,
          currency_id: [1, 'EUR'],
          state: 'posted',
          date: '2026-09-02',
          write_date: '2026-09-02 11:00:00',
          partner_id: [7, 'Azure Interior'],
        },
      ],
      customers: [
        {
          id: 7,
          name: 'Azure Interior',
          create_date: '2026-08-01 10:00:00',
          write_date: '2026-08-01 10:00:00',
        },
      ],
    },
    expected: [
      {
        resource: 'sale_orders',
        id: '10',
        type: 'order',
        amountMinor: 115_000,
        currency: 'EUR',
        status: 'sale',
        customer: '7',
        occurredAt: '2026-09-01T10:00:00.000Z',
      },
      { resource: 'sale_orders', id: '11', type: 'order', amountMinor: 9_990, status: 'draft' },
      {
        resource: 'payments',
        id: '3',
        type: 'payment',
        amountMinor: 115_000,
        confirmed: true,
        customer: '7',
      },
      { resource: 'customers', id: '7', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/jsonrpc')
      const args = (r.body!['params'] as { args: unknown[] }).args
      expect(args.slice(0, 5)).toEqual(['acme', 2, 'odoo-key-1', 'sale.order', 'search_read'])
      expect(args[6]).toMatchObject({ limit: 1, offset: 0 })
    },
  },
  kommo: {
    values: { subdomain: 'acme', token: 'kommo-jwt-1', currency: 'USD' },
    envelope: { _page: 1, _links: {} },
    records: {
      leads: [
        {
          id: 3912171,
          name: 'Deal',
          price: 12000,
          status_id: 142,
          pipeline_id: 1,
          created_at: unix('01'),
          updated_at: unix('02'),
          _embedded: { contacts: [{ id: 71 }] },
        },
        {
          id: 3912172,
          name: 'Deal 2',
          price: 0,
          status_id: 143,
          created_at: unix('03'),
          updated_at: unix('03'),
          _embedded: { contacts: [] },
        },
      ],
      contacts: [{ id: 71, name: 'Jo', created_at: unix('01'), updated_at: unix('01') }],
    },
    expected: [
      {
        resource: 'leads',
        id: '3912171',
        type: 'opportunity',
        amountMinor: 1_200_000,
        status: '142',
        customer: '71',
      },
      { resource: 'leads', id: '3912172', type: 'opportunity', amountMinor: 0, status: '143' },
      { resource: 'contacts', id: '71', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.host).toBe('acme.kommo.com')
      expect(r.url.searchParams.get('with')).toBe('contacts')
      expect(r.url.searchParams.get('filter[updated_at][from]')).toBe(
        String(Date.parse(HISTORY_FROM) / 1000),
      )
    },
  },
  shopify: {
    values: { shop: 'acme', token: 'shpat_abc' },
    envelope: { extensions: { cost: {} } },
    records: {
      orders: [
        {
          id: 'gid://shopify/Order/1',
          name: '#1001',
          createdAt: t('01'),
          updatedAt: t('02'),
          displayFinancialStatus: 'PAID',
          displayFulfillmentStatus: 'FULFILLED',
          totalPriceSet: { shopMoney: { amount: '49.95', currencyCode: 'CAD' } },
          customer: { id: 'gid://shopify/Customer/9' },
        },
        {
          id: 'gid://shopify/Order/2',
          name: '#1002',
          createdAt: t('03'),
          updatedAt: t('03'),
          displayFinancialStatus: 'PENDING',
          displayFulfillmentStatus: 'UNFULFILLED',
          totalPriceSet: { shopMoney: { amount: '5.00', currencyCode: 'CAD' } },
          customer: null,
        },
      ],
      customers: [
        {
          id: 'gid://shopify/Customer/9',
          displayName: 'Ann',
          createdAt: t('01'),
          updatedAt: t('01'),
        },
      ],
    },
    expected: [
      {
        resource: 'orders',
        id: 'gid://shopify/Order/1',
        type: 'order',
        amountMinor: 4_995,
        currency: 'CAD',
        status: 'FULFILLED',
        customer: 'gid://shopify/Customer/9',
      },
      {
        resource: 'orders',
        id: 'gid://shopify/Order/2',
        type: 'order',
        amountMinor: 500,
        status: 'UNFULFILLED',
      },
      {
        resource: 'paid_orders',
        id: 'gid://shopify/Order/1',
        type: 'payment',
        amountMinor: 4_995,
        confirmed: true,
      },
      { resource: 'customers', id: 'gid://shopify/Customer/9', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.toString()).toBe('https://acme.myshopify.com/admin/api/2026-10/graphql.json')
      expect(r.headers['X-Shopify-Access-Token']).toBe('shpat_abc')
      expect(r.body).toMatchObject({ variables: { first: 1, q: `updated_at:>=${HISTORY_FROM}` } })
    },
  },
  woocommerce: {
    values: { siteUrl: 'https://shop.example.com/', consumerKey: 'ck_1', consumerSecret: 'cs_1' },
    records: {
      orders: [
        {
          id: 727,
          status: 'completed',
          currency: 'USD',
          total: '29.35',
          customer_id: 26,
          date_created_gmt: '2026-09-01T10:00:00',
          date_modified_gmt: '2026-09-02T10:00:00',
        },
        {
          id: 728,
          status: 'pending',
          currency: 'USD',
          total: '10.00',
          customer_id: 0,
          date_created_gmt: '2026-09-03T10:00:00',
          date_modified_gmt: '2026-09-03T10:00:00',
        },
      ],
      customers: [
        {
          id: 26,
          first_name: 'John',
          date_created_gmt: '2026-08-01T10:00:00',
          date_modified_gmt: '2026-08-01T10:00:00',
        },
      ],
    },
    expected: [
      {
        resource: 'orders',
        id: '727',
        type: 'order',
        amountMinor: 2_935,
        currency: 'USD',
        status: 'completed',
        customer: '26',
        occurredAt: '2026-09-01T10:00:00.000Z',
      },
      { resource: 'orders', id: '728', type: 'order', amountMinor: 1_000, status: 'pending' },
      { resource: 'paid_orders', id: '727', type: 'payment', amountMinor: 2_935, confirmed: true },
      { resource: 'customers', id: '26', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/wp-json/wc/v3/orders')
      expect(r.headers['authorization']).toBe(
        `Basic ${Buffer.from('ck_1:cs_1').toString('base64')}`,
      )
      expect(r.url.searchParams.get('modified_after')).toBe(HISTORY_FROM)
    },
  },
  bigcommerce: {
    values: { storeHash: 'abc123', token: 'bc-token-1' },
    envelope: { meta: { pagination: {} } },
    records: {
      orders: [
        {
          id: 100,
          status: 'Completed',
          payment_status: 'captured',
          total_inc_tax: '225.0000',
          currency_code: 'USD',
          customer_id: 11,
          date_created: 'Tue, 01 Sep 2026 10:00:00 +0000',
          date_modified: 'Wed, 02 Sep 2026 10:00:00 +0000',
        },
        {
          id: 101,
          status: 'Pending',
          payment_status: '',
          total_inc_tax: '15.0000',
          currency_code: 'USD',
          customer_id: 0,
          date_created: 'Thu, 03 Sep 2026 10:00:00 +0000',
          date_modified: 'Thu, 03 Sep 2026 10:00:00 +0000',
        },
      ],
      customers: [{ id: 11, first_name: 'Jane', date_created: t('01'), date_modified: t('01') }],
    },
    expected: [
      {
        resource: 'orders',
        id: '100',
        type: 'order',
        amountMinor: 22_500,
        status: 'Completed',
        customer: '11',
        occurredAt: '2026-09-01T10:00:00.000Z',
      },
      { resource: 'orders', id: '101', type: 'order', amountMinor: 1_500, status: 'Pending' },
      { resource: 'paid_orders', id: '100', type: 'payment', amountMinor: 22_500, confirmed: true },
      { resource: 'customers', id: '11', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/stores/abc123/v2/orders')
      expect(r.headers['X-Auth-Token']).toBe('bc-token-1')
    },
  },
  stripe: {
    values: { secretKey: 'rk_live_1' },
    envelope: { object: 'list', url: '/v1/charges' },
    records: {
      charges: [
        {
          id: 'ch_1',
          object: 'charge',
          amount: 2000,
          currency: 'usd',
          status: 'succeeded',
          created: unix('01'),
          customer: 'cus_1',
        },
        {
          id: 'ch_2',
          object: 'charge',
          amount: 500,
          currency: 'usd',
          status: 'failed',
          created: unix('02'),
          customer: null,
        },
      ],
      refunds: [
        {
          id: 're_1',
          object: 'refund',
          amount: 1000,
          currency: 'usd',
          status: 'succeeded',
          created: unix('03'),
          charge: 'ch_1',
        },
      ],
      customers: [{ id: 'cus_1', object: 'customer', name: 'Jenny', created: unix('01') }],
    },
    expected: [
      {
        resource: 'charges',
        id: 'ch_1',
        type: 'payment',
        amountMinor: 2_000,
        currency: 'USD',
        confirmed: true,
        direction: 'incoming',
        customer: 'cus_1',
      },
      { resource: 'charges', id: 'ch_2', type: 'payment', amountMinor: 500, confirmed: false },
      {
        resource: 'refunds',
        id: 're_1',
        type: 'payment',
        amountMinor: 1_000,
        direction: 'refund',
        confirmed: true,
      },
      { resource: 'customers', id: 'cus_1', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['authorization']).toBe('Bearer rk_live_1')
      expect(r.url.searchParams.get('created[gte]')).toBe(String(Date.parse(HISTORY_FROM) / 1000))
    },
  },
  square: {
    values: { token: 'EAAA-1' },
    records: {
      payments: [
        {
          id: 'p1',
          amount_money: { amount: 1000, currency: 'USD' },
          status: 'COMPLETED',
          created_at: t('01'),
          updated_at: t('01'),
          customer_id: 'c1',
        },
        {
          id: 'p2',
          amount_money: { amount: 250, currency: 'USD' },
          status: 'FAILED',
          created_at: t('02'),
          updated_at: t('02'),
        },
      ],
      refunds: [
        {
          id: 'r1',
          amount_money: { amount: 100, currency: 'USD' },
          status: 'COMPLETED',
          created_at: t('03'),
          updated_at: t('03'),
          payment_id: 'p1',
        },
      ],
      customers: [{ id: 'c1', given_name: 'Amelia', created_at: t('01'), updated_at: t('01') }],
    },
    expected: [
      {
        resource: 'payments',
        id: 'p1',
        type: 'payment',
        amountMinor: 1_000,
        confirmed: true,
        customer: 'c1',
      },
      { resource: 'payments', id: 'p2', type: 'payment', amountMinor: 250, confirmed: false },
      {
        resource: 'refunds',
        id: 'r1',
        type: 'payment',
        amountMinor: 100,
        direction: 'refund',
        confirmed: true,
      },
      { resource: 'customers', id: 'c1', type: 'customer' },
    ],
    auth: (r) => {
      expect(r.headers['Square-Version']).toBe('2025-07-16')
      expect(r.url.searchParams.get('begin_time')).toBe(HISTORY_FROM)
    },
  },
  activecampaign: {
    values: { account: 'acme.api-us1.com', apiKey: 'ac-key-1' },
    envelope: { meta: { total: '2' } },
    records: {
      deals: [
        {
          id: '1',
          title: 'Deal',
          value: '45000',
          currency: 'usd',
          status: '1',
          contact: '51',
          cdate: '2026-09-01T10:00:00-05:00',
          mdate: '2026-09-02T10:00:00-05:00',
        },
        {
          id: '2',
          title: 'Deal 2',
          value: '0',
          currency: 'usd',
          status: '0',
          contact: '51',
          cdate: '2026-09-03T10:00:00-05:00',
          mdate: '2026-09-03T10:00:00-05:00',
        },
      ],
      contacts: [
        {
          id: '51',
          firstName: 'John',
          cdate: '2026-08-01T10:00:00-05:00',
          udate: '2026-08-01T10:00:00-05:00',
        },
      ],
    },
    expected: [
      {
        resource: 'deals',
        id: '1',
        type: 'opportunity',
        amountMinor: 45_000,
        currency: 'USD',
        status: '1',
        customer: '51',
      },
      { resource: 'deals', id: '2', type: 'opportunity', amountMinor: 0, status: '0' },
      { resource: 'contacts', id: '51', type: 'customer' },
    ],
    auth: (r) => expect(r.headers['Api-Token']).toBe('ac-key-1'),
  },
  mailchimp: {
    values: { server: 'us6', apiKey: 'abc123-us6', listId: '57afe96172' },
    envelope: { list_id: '57afe96172', total_items: 2 },
    records: {
      members: [
        {
          id: '852aaa9532cb36adfb5e9fef7a4206a9',
          email_address: 'a@example.com',
          status: 'subscribed',
          timestamp_opt: '2026-09-01T10:00:00+00:00',
          last_changed: '2026-09-01T10:00:00+00:00',
        },
        {
          id: '952aaa9532cb36adfb5e9fef7a4206a9',
          email_address: 'b@example.com',
          status: 'unsubscribed',
          timestamp_opt: '',
          last_changed: '2026-09-02T10:00:00+00:00',
        },
      ],
    },
    expected: [
      {
        resource: 'members',
        id: '852aaa9532cb36adfb5e9fef7a4206a9',
        type: 'lead',
        status: 'subscribed',
      },
      {
        resource: 'members',
        id: '952aaa9532cb36adfb5e9fef7a4206a9',
        type: 'lead',
        status: 'unsubscribed',
      },
    ],
    auth: (r) => {
      expect(r.url.host).toBe('us6.api.mailchimp.com')
      expect(r.headers['authorization']).toBe(
        `Basic ${Buffer.from('aera:abc123-us6').toString('base64')}`,
      )
    },
  },
  intercom: {
    values: { token: 'dG9rOjEx' },
    envelope: { type: 'list', total_count: 3 },
    records: {
      users: [
        {
          type: 'contact',
          id: 'u1',
          role: 'user',
          name: 'Joe',
          created_at: unix('01'),
          updated_at: unix('02'),
        },
        {
          type: 'contact',
          id: 'l1',
          role: 'lead',
          name: null,
          created_at: unix('03'),
          updated_at: unix('03'),
        },
      ],
    },
    // Both resources read /contacts; each keeps only its role.
    expected: [
      { resource: 'users', id: 'u1', type: 'customer' },
      { resource: 'leads', id: 'l1', type: 'lead', status: 'lead' },
    ],
    auth: (r) => expect(r.headers['Intercom-Version']).toBe('2.11'),
  },
  calendly: {
    values: { token: 'cal-pat-1', organization: 'https://api.calendly.com/organizations/AAAA' },
    records: {
      events: [
        {
          uri: 'https://api.calendly.com/scheduled_events/E1',
          name: 'Intro',
          status: 'active',
          start_time: t('10'),
          created_at: t('01'),
          updated_at: t('01'),
        },
        {
          uri: 'https://api.calendly.com/scheduled_events/E2',
          name: 'Demo',
          status: 'canceled',
          start_time: t('11'),
          created_at: t('02'),
          updated_at: t('05'),
        },
      ],
    },
    expected: [
      {
        resource: 'events',
        id: 'https://api.calendly.com/scheduled_events/E1',
        type: 'booking',
        amountMinor: null,
        status: 'active',
      },
      {
        resource: 'events',
        id: 'https://api.calendly.com/scheduled_events/E2',
        type: 'booking',
        status: 'canceled',
      },
    ],
    auth: (r) => {
      expect(r.url.searchParams.get('organization')).toBe(
        'https://api.calendly.com/organizations/AAAA',
      )
      expect(r.url.searchParams.get('min_start_time')).toBe(HISTORY_FROM)
    },
  },
  airtable: {
    values: {
      token: 'patAbc.123',
      baseId: 'appAAAAAAAAAAAAAA',
      tableId: 'tblBBBBBBBBBBBBBB',
      entity: 'order',
      amountField: 'fldCCCCCCCCCCCCCC',
      statusField: 'fldDDDDDDDDDDDDDD',
      currency: 'EUR',
    },
    records: {
      records: [
        {
          id: 'rec1',
          createdTime: t('01'),
          fields: { fldCCCCCCCCCCCCCC: 120.5, fldDDDDDDDDDDDDDD: 'Paid' },
        },
        { id: 'rec2', createdTime: t('02'), fields: { fldDDDDDDDDDDDDDD: 'New' } },
      ],
    },
    expected: [
      {
        resource: 'records',
        id: 'rec1',
        type: 'order',
        amountMinor: 12_050,
        currency: 'EUR',
        status: 'Paid',
      },
      { resource: 'records', id: 'rec2', type: 'order', amountMinor: null, status: 'New' },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/v0/appAAAAAAAAAAAAAA/tblBBBBBBBBBBBBBB')
      expect(r.url.searchParams.get('returnFieldsByFieldId')).toBe('true')
    },
  },
  // googleAds:search REST JSON (camelCase, int64 as strings), one row per campaign per date.
  'google-ads': {
    values: { customerId: '123-456-7890', currency: 'USD', utmCampaign: 'id' },
    records: {
      campaign_days: [
        {
          segments: { date: '2026-09-10' },
          campaign: {
            resourceName: 'customers/1234567890/campaigns/111',
            id: '111',
            name: 'Brand',
          },
          metrics: { costMicros: '12345670000', impressions: '1000', clicks: '50' },
        },
        {
          segments: { date: '2026-09-10' },
          campaign: {
            resourceName: 'customers/1234567890/campaigns/222',
            id: '222',
            name: 'Search',
          },
          metrics: { costMicros: '0', impressions: '0', clicks: '0' },
        },
      ],
    },
    envelope: { fieldMask: 'segments.date,campaign.id,campaign.name,metrics.costMicros' },
    expected: [
      {
        resource: 'campaign_days',
        id: '2026-09-10:111',
        type: 'marketing_performance',
        amountMinor: 1_234_567,
        currency: 'USD',
        campaign: '111',
        occurredAt: '2026-09-10T00:00:00.000Z',
      },
      {
        resource: 'campaign_days',
        id: '2026-09-10:222',
        type: 'marketing_performance',
        amountMinor: 0,
      },
    ],
    auth: (r) => {
      expect(r.method).toBe('POST')
      expect(r.url.toString()).toBe(
        'https://googleads.googleapis.com/v25/customers/1234567890/googleAds:search',
      )
      expect(r.headers['authorization']).toBe('Bearer oauth-access-token')
      expect(r.headers['login-customer-id']).toBeUndefined()
      expect(r.body?.['query']).toBe(
        "SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE segments.date BETWEEN '2026-07-01' AND '2026-10-01'",
      )
      expect(r.body).not.toHaveProperty('pageToken')
    },
  },
  // Ad account Insights with level=campaign and time_increment=1: `spend` is a numeric string.
  'meta-ads': {
    values: { adAccountId: 'act_1234567890', accessToken: 'EAAB-system-user' },
    records: {
      campaign_days: [
        {
          campaign_id: '2384',
          campaign_name: 'Lead gen',
          spend: '45.67',
          impressions: '3000',
          clicks: '41',
          date_start: '2026-09-12',
          date_stop: '2026-09-12',
          account_currency: 'EUR',
        },
        {
          campaign_id: '2390',
          campaign_name: 'Retargeting',
          spend: '0.5',
          impressions: '20',
          clicks: '0',
          date_start: '2026-09-12',
          date_stop: '2026-09-12',
          account_currency: 'EUR',
        },
      ],
    },
    expected: [
      {
        resource: 'campaign_days',
        id: '2026-09-12:2384',
        type: 'marketing_performance',
        amountMinor: 4_567,
        currency: 'EUR',
        campaign: '2384',
      },
      {
        resource: 'campaign_days',
        id: '2026-09-12:2390',
        type: 'marketing_performance',
        amountMinor: 50,
      },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/v25.0/act_1234567890/insights')
      expect(r.url.searchParams.get('access_token')).toBe('EAAB-system-user')
      expect(r.url.searchParams.get('level')).toBe('campaign')
      expect(r.url.searchParams.get('time_increment')).toBe('1')
      expect(r.url.searchParams.get('time_range')).toBe(
        '{"since":"2026-07-01","until":"2026-10-01"}',
      )
      expect(r.headers['authorization']).toBeUndefined()
    },
  },
  // runReport rows: dimensionValues / metricValues in request order; `date` is YYYYMMDD.
  'google-analytics': {
    values: { propertyId: '123456789', currency: 'USD', timezone: '+00:00' },
    envelope: {
      dimensionHeaders: [{ name: 'transactionId' }, { name: 'date' }],
      metricHeaders: [{ name: 'purchaseRevenue', type: 'TYPE_CURRENCY' }],
      rowCount: 2,
      kind: 'analyticsData#runReport',
    },
    records: {
      purchases: [
        {
          dimensionValues: [{ value: 'T-1001' }, { value: '20260915' }],
          metricValues: [{ value: '129.99' }],
        },
        {
          dimensionValues: [{ value: 'T-1002' }, { value: '20260916' }],
          metricValues: [{ value: '20' }],
        },
      ],
    },
    expected: [
      {
        resource: 'purchases',
        id: 'T-1001',
        type: 'order',
        amountMinor: 12_999,
        currency: 'USD',
        occurredAt: '2026-09-15T00:00:00.000Z',
      },
      { resource: 'purchases', id: 'T-1002', type: 'order', amountMinor: 2_000 },
    ],
    auth: (r) => {
      expect(r.url.pathname).toBe('/v1beta/properties/123456789:runReport')
      expect(r.headers['authorization']).toBe('Bearer oauth-access-token')
      expect(r.body).toMatchObject({
        dateRanges: [{ startDate: '2026-07-01', endDate: '2026-10-01' }],
        dimensions: [{ name: 'transactionId' }, { name: 'date' }],
        metrics: [{ name: 'purchaseRevenue' }],
        limit: 1,
        offset: 0,
      })
    },
  },
}

describePresetFixtures('global api presets', GLOBAL_PRESETS, GLOBAL_FIXTURES)

it('Airtable OAuth supports explicitly classified bookings/products without silently coercing to deals', () => {
  const preset = presetById('airtable')!
  for (const entity of ['booking', 'product_or_service']) {
    const compiled = compileOAuthPreset(preset, {
      baseId: 'appAAAAAAAAAAAAAA',
      tableId: 'tblBBBBBBBBBBBBBB',
      entity,
      currency: 'USD',
    })
    expect(compiled.config.resources[0]?.entityType).toBe(entity)
    expect(compiled.config.resources[0]?.path).toBe('/appAAAAAAAAAAAAAA/tblBBBBBBBBBBBBBB')
    expect(compiled.config.resources[0]?.query?.['returnFieldsByFieldId']).toBe('true')
    expect(compiled.secrets).toEqual({})
  }
})

it('Airtable OAuth imports authorized primary record names for customers and products', () => {
  const preset = presetById('airtable')!
  const labelField = 'fld11111111111111'
  for (const entity of ['customer', 'product_or_service', 'booking']) {
    const compiled = compileOAuthPreset(preset, {
      baseId: 'appAAAAAAAAAAAAAA',
      tableId: 'tblBBBBBBBBBBBBBB',
      entity,
      labelField,
      currency: 'RUB',
    })
    expect(compiled.fieldMaps.records).toMatchObject({
      label: { path: `fields.${labelField}` },
    })
    expect(compiled.fieldMaps.records).not.toHaveProperty('status')
    expect(compiled.fieldMaps.records).not.toHaveProperty('amount')
  }
})

it('discovers the Calendly organization with the customer token', async () => {
  const seen: string[] = []
  const values = await discoverPresetValues(
    presetById('calendly')!,
    { token: 'cal-pat-1' },
    {
      transport: async (request) => {
        seen.push(`${request.url.pathname} ${request.headers['authorization']}`)
        return {
          status: 200,
          headers: {},
          body: {
            resource: {
              uri: 'u',
              current_organization: 'https://api.calendly.com/organizations/AAAA',
            },
          },
          bytes: 0,
          durationMs: 1,
        }
      },
    },
  )
  expect(seen).toEqual(['/users/me Bearer cal-pat-1'])
  expect(values['organization']).toBe('https://api.calendly.com/organizations/AAAA')
  expect(NOW.getUTCFullYear()).toBe(2026)
})
