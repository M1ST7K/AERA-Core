import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  createGenericWebhookConnector,
  GENERIC_ENTITY_TYPES,
} from '@aera/connector-generic-webhook'
import { createRawEnvelope, type NormalizedEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  buildGenericEvent,
  compileOAuthPreset,
  compilePreset,
  presetCatalog,
  PRESETS,
  presetById,
  publicPreset,
  isOAuthOnly,
  type IntegratorPreset,
  type WebhookPreset,
} from './index'

const SECRET = 'whsec-0123456789abcdef'
const NOW = '2026-10-01T12:00:00.000Z'

/** What each platform trigger delivers, in the system's own API field names (docs examples). */
const SAMPLES: Record<string, Array<{ record: unknown; expect: Record<string, unknown> }>> = {
  // The customer's own system: field names are whatever it sends.
  'any-webhook': [
    {
      record: {
        id: 'q-77',
        status: 'new',
        aera_lead_id: 'al_9',
        updated_at: '2026-09-21T09:00:00Z',
      },
      expect: { type: 'lead', id: 'q-77', status: 'new', aeraLeadId: 'al_9' },
    },
    {
      record: {
        id: 'ord-5',
        total: '1250.50',
        currency: 'RUB',
        status: 'paid',
        customer_id: 'c-1',
        updated_at: '2026-09-21T10:00:00Z',
      },
      expect: {
        type: 'order',
        id: 'ord-5',
        amountMinor: 125_050,
        currency: 'RUB',
        status: 'paid',
        customer: 'c-1',
      },
    },
    {
      record: {
        id: 'pay-5',
        amount: 1250.5,
        currency: 'RUB',
        order_id: 'ord-5',
        paid_at: '2026-09-21T10:05:00Z',
      },
      expect: {
        type: 'payment',
        id: 'pay-5',
        amountMinor: 125_050,
        currency: 'RUB',
        outcome: 'ord-5',
        confirmed: true,
        direction: 'incoming',
      },
    },
  ],
  megaplan: [
    {
      record: {
        Id: 1001,
        Name: 'Поставка',
        FinalPrice: '45000.50',
        Status: 'Выиграна',
        TimeUpdated: '2026-09-20T10:00:00+03:00',
        Contractor: { Id: 77 },
      },
      expect: {
        type: 'opportunity',
        id: '1001',
        amountMinor: 4_500_050,
        currency: 'RUB',
        status: 'Выиграна',
        customer: '77',
      },
    },
  ],
  tilda: [
    {
      record: {
        tranid: '1234567:8901234',
        formid: 'form1',
        Name: 'Иван',
        aera_lead_id: 'al_42',
        received_at: '2026-09-21T09:00:00Z',
      },
      expect: { type: 'lead', id: '1234567:8901234', status: 'new', aeraLeadId: 'al_42' },
    },
    {
      record: {
        tranid: '1234567:8901235',
        payment: { orderid: '1700001', amount: '2990' },
        received_at: '2026-09-21T09:05:00Z',
      },
      expect: { type: 'order', id: '1700001', amountMinor: 299_000, currency: 'RUB' },
    },
  ],
  salesforce: [
    {
      record: {
        Id: '006Dn000004Xyz1',
        Amount: 125000,
        CurrencyIsoCode: 'USD',
        StageName: 'Closed Won',
        AccountId: '001Dn0000',
        LastModifiedDate: '2026-09-22T15:04:05.000+0000',
      },
      expect: {
        type: 'opportunity',
        id: '006Dn000004Xyz1',
        amountMinor: 12_500_000,
        currency: 'USD',
        status: 'Closed Won',
        customer: '001Dn0000',
      },
    },
  ],
  zoho_crm: [
    {
      record: {
        id: '4150868000000624001',
        Deal_Name: 'Deal',
        Amount: 3000.75,
        Currency: 'EUR',
        Stage: 'Negotiation/Review',
        Modified_Time: '2026-09-22T10:00:00+05:30',
        Account_Name: { id: '4150868000000224005', name: 'Acme' },
      },
      expect: {
        type: 'opportunity',
        id: '4150868000000624001',
        amountMinor: 300_075,
        currency: 'EUR',
        status: 'Negotiation/Review',
      },
    },
  ],
  dynamics365: [
    {
      record: {
        opportunityid: 'b6f7b1c2-0000-0000-0000-000000000001',
        estimatedvalue: 9999.99,
        statecode: 1,
        modifiedon: '2026-09-23T08:00:00Z',
        _customerid_value: 'acc-1',
      },
      expect: {
        type: 'opportunity',
        id: 'b6f7b1c2-0000-0000-0000-000000000001',
        amountMinor: 999_999,
        currency: 'USD',
        status: '1',
      },
    },
  ],
  quickbooks: [
    {
      record: {
        Id: '130',
        TotalAmt: 362.07,
        CurrencyRef: { value: 'USD' },
        CustomerRef: { value: '1' },
        MetaData: { LastUpdatedTime: '2026-09-24T10:00:00-07:00' },
      },
      expect: {
        type: 'order',
        id: '130',
        amountMinor: 36_207,
        currency: 'USD',
        status: 'invoiced',
      },
    },
    {
      record: {
        Id: '163',
        TotalAmt: 55.0,
        CurrencyRef: { value: 'USD' },
        CustomerRef: { value: '1' },
        MetaData: { LastUpdatedTime: '2026-09-24T11:00:00-07:00' },
      },
      expect: {
        type: 'payment',
        id: '163',
        amountMinor: 5_500,
        currency: 'USD',
        confirmed: true,
        direction: 'incoming',
      },
    },
  ],
  xero: [
    {
      record: {
        InvoiceID: 'inv-1',
        Type: 'ACCREC',
        Total: 115.0,
        CurrencyCode: 'NZD',
        Status: 'AUTHORISED',
        UpdatedDateUTC: '2026-09-25T02:00:00Z',
        Contact: { ContactID: 'c-1' },
      },
      expect: {
        type: 'order',
        id: 'inv-1',
        amountMinor: 11_500,
        currency: 'NZD',
        status: 'AUTHORISED',
      },
    },
    {
      record: {
        PaymentID: 'pay-1',
        Amount: 115.0,
        Invoice: { InvoiceID: 'inv-1', CurrencyCode: 'NZD' },
        UpdatedDateUTC: '2026-09-26T02:00:00Z',
      },
      expect: {
        type: 'payment',
        id: 'pay-1',
        amountMinor: 11_500,
        currency: 'NZD',
        confirmed: true,
        outcome: 'inv-1',
      },
    },
  ],
  paypal: [
    {
      record: {
        id: 'WH-1',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
          id: '2GG279541U471931P',
          status: 'COMPLETED',
          amount: { value: '10.99', currency_code: 'USD' },
          update_time: '2026-09-27T10:00:00Z',
        },
      },
      expect: {
        type: 'payment',
        id: '2GG279541U471931P',
        amountMinor: 1_099,
        confirmed: true,
        direction: 'incoming',
      },
    },
    {
      record: {
        id: 'WH-2',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
          id: '1JU08902781691411',
          status: 'COMPLETED',
          amount: { value: '1.00', currency_code: 'USD' },
          update_time: '2026-09-28T10:00:00Z',
        },
      },
      expect: { type: 'payment', id: '1JU08902781691411', amountMinor: 100, direction: 'refund' },
    },
  ],
}

const integrators = PRESETS.filter(
  (p): p is IntegratorPreset | WebhookPreset => p.method === 'integrator' || p.method === 'webhook',
)

async function deliver(
  preset: IntegratorPreset | WebhookPreset,
  body: string,
  headers: Record<string, string>,
) {
  const connector = createGenericWebhookConnector({
    entityTypes: [...GENERIC_ENTITY_TYPES],
    verification: 'token',
  })
  const ctx = { credentials: { webhookSecret: SECRET } } as never
  const events = await connector.handleWebhook!(ctx, { headers, body, receivedAt: NOW })
  const normalized: NormalizedEnvelope[] = []
  for (const event of events)
    normalized.push(
      ...(await connector.normalize({
        envelope: createRawEnvelope({
          id: 'raw',
          workspaceId: 'ws',
          connectionId: preset.id,
          providerKey: connector.key,
          providerVersion: connector.version,
          connectorVersion: connector.version,
          mappingVersion: 1,
          event,
          receivedAt: NOW,
        }),
        payload: event.payload,
      })),
    )
  return normalized
}

describe('integrator presets: webhook mapping', () => {
  it('every integrator event has a sample', () => {
    for (const preset of integrators)
      expect(SAMPLES[preset.id]?.length, preset.id).toBe(preset.events.length)
  })

  it.each(integrators.flatMap((p) => p.events.map((_e, i) => [`${p.id}#${i}`, p, i] as const)))(
    '%s maps the platform record to a canonical record',
    async (_label, preset, index) => {
      const sample = SAMPLES[preset.id]![index]!
      const event = buildGenericEvent(preset.events[index]!, sample.record)
      const [record, ...rest] = await deliver(preset, JSON.stringify(event), {
        'x-aera-token': SECRET,
      })
      expect(rest).toEqual([])
      const want = sample.expect
      expect(record!.canonicalType).toBe(want['type'])
      expect(record!.source.providerEntityId).toBe(want['id'])
      const money =
        record!.canonicalType === 'payment'
          ? record!.attributes.amount
          : 'expectedValue' in record!.attributes
            ? record!.attributes.expectedValue
            : undefined
      if (want['amountMinor'] !== undefined) {
        expect(money?.amountMinor).toBe(want['amountMinor'])
        expect(Number.isInteger(money?.amountMinor)).toBe(true)
      } else expect(money ?? null).toBeNull()
      if (want['currency']) expect(money?.currency).toBe(want['currency'])
      if (want['status']) expect(record!.nativeStatus).toBe(want['status'])
      if (want['customer'])
        expect(record!.relations.customer?.providerEntityId).toBe(want['customer'])
      if (want['outcome']) expect(record!.relations.outcome?.providerEntityId).toBe(want['outcome'])
      if (want['aeraLeadId'])
        expect(record!.identifiers).toContainEqual({
          method: 'aera_lead_id',
          value: want['aeraLeadId'],
        })
      if (record!.canonicalType === 'payment') {
        if (want['confirmed'] !== undefined)
          expect(record!.attributes.confirmed).toBe(want['confirmed'])
        if (want['direction']) expect(record!.attributes.direction).toBe(want['direction'])
      }
    },
  )

  it('rejects a wrong or missing token and accepts Authorization: Bearer', async () => {
    const preset = presetById('salesforce') as IntegratorPreset
    const body = JSON.stringify(
      buildGenericEvent(preset.events[0]!, SAMPLES['salesforce']![0]!.record),
    )
    await expect(deliver(preset, body, { 'x-aera-token': 'nope' })).rejects.toMatchObject({
      code: 'WEBHOOK_SIGNATURE_INVALID',
    })
    await expect(deliver(preset, body, {})).rejects.toMatchObject({
      code: 'WEBHOOK_SIGNATURE_INVALID',
    })
    expect(await deliver(preset, body, { authorization: `Bearer ${SECRET}` })).toHaveLength(1)
    // The default (HMAC) endpoint never accepts a bare token.
    const hmac = createGenericWebhookConnector({ entityTypes: ['opportunity'] })
    await expect(
      hmac.handleWebhook!({ credentials: { webhookSecret: SECRET } } as never, {
        headers: { 'x-aera-token': SECRET },
        body,
        receivedAt: NOW,
      }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_SIGNATURE_INVALID' })
  })
})

describe('catalog', () => {
  it('has 56 systems with unique ids and every method represented', () => {
    expect(PRESETS).toHaveLength(56)
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(56)
    const count = (m: string) => PRESETS.filter((p) => p.method === m).length
    expect({
      native: count('native'),
      api: count('api'),
      integrator: count('integrator'),
      webhook: count('webhook'),
    }).toEqual({ native: 1, api: 46, integrator: 8, webhook: 1 })
  })

  it('ids are URL-safe; OAuth providers use the preset id as their client', () => {
    for (const p of PRESETS) expect(p.id, p.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/)
    for (const p of PRESETS)
      if (p.method === 'api' && p.oauth && p.id !== 'bitrix24') {
        expect(p.oauth.client, p.id).toBe(p.id)
        expect(p.id, p.id).toMatch(/^[a-z0-9][a-z0-9-]{0,47}$/)
      }
    expect(PRESETS.filter(isOAuthOnly).map((p) => p.id)).toEqual([
      'vk-ads',
      'google-ads',
      'google-analytics',
    ])
  })

  it('ad cabinets are spend-only sources (auxiliary, no business slot)', () => {
    const ads = PRESETS.filter((p) => p.category === 'advertising')
    expect(ads.map((p) => p.id)).toEqual(['yandex-direct', 'vk-ads', 'google-ads', 'meta-ads'])
    for (const p of ads) {
      if (p.method !== 'api') throw new Error(p.id)
      const values = Object.fromEntries(
        p.fields.map((f) => [
          f.key,
          f.secret ? 'secret-value' : (f.default ?? f.placeholder ?? '1234567890'),
        ]),
      )
      const compiled = isOAuthOnly(p) ? compileOAuthPreset(p, values) : compilePreset(p, values)
      expect(
        compiled.config.resources.every((r) => r.entityType === 'ad_spend'),
        p.id,
      ).toBe(true)
    }
  })

  it('documents every preset and every input in Russian and English', () => {
    for (const p of PRESETS) {
      expect(p.docsUrl, p.id).toMatch(/^https:\/\//)
      expect(p.reads.ru && p.reads.en, p.id).toBeTruthy()
      for (const f of p.fields) {
        expect(f.label.ru && f.label.en && f.help.ru && f.help.en, `${p.id}.${f.key}`).toBeTruthy()
      }
      // Every api preset takes a key, except OAuth-only systems (connected by consent only).
      if (p.method === 'api')
        expect(p.fields.some((f) => f.secret) || isOAuthOnly(p), p.id).toBe(true)
      if (p.method === 'integrator') {
        expect(p.integrators.length, p.id).toBeGreaterThan(0)
        for (const i of p.integrators) expect(i.url).toMatch(/^https:\/\//)
      }
    }
  })

  it('public entries carry no templates, mapping internals or secrets', () => {
    for (const p of PRESETS) {
      const keys: string[] = []
      const walk = (v: unknown) => {
        if (v && typeof v === 'object')
          for (const [k, child] of Object.entries(v)) {
            keys.push(k)
            walk(child)
          }
      }
      walk(publicPreset(p, 'ru'))
      for (const internal of ['resources', 'fieldMaps', 'statusMaps', 'auth', 'build', 'discover'])
        expect(keys, p.id).not.toContain(internal)
      expect(publicPreset(p, 'en').fields.every((f) => typeof f.secret === 'boolean')).toBe(true)
    }
    const tilda = publicPreset(presetById('tilda')!, 'en')
    expect(tilda.instructions?.steps.length).toBeGreaterThan(3)
    expect(tilda.instructions?.events[0]?.bodyTemplate).toMatchObject({
      external_id: '{{tranid}}',
      entity_type: 'lead',
    })
  })

  it('docs/integrations/catalog.json matches the catalog (UPDATE_CATALOG=1 rewrites it)', () => {
    const file = fileURLToPath(new URL('../../../docs/integrations/catalog.json', import.meta.url))
    // Compared as data: the file itself is formatted by Prettier.
    if (process.env['UPDATE_CATALOG'] === '1')
      writeFileSync(file, `${JSON.stringify(presetCatalog(), null, 2)}\n`)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(presetCatalog())
  })
})

describe('direct key links', () => {
  it('are HTTPS, use only the preset fields as placeholders and come with steps', () => {
    const withLinks = PRESETS.filter((p) => p.keyUrl)
    expect(withLinks.map((p) => p.id).sort()).toEqual([
      'cloudpayments',
      'pipedrive',
      'stripe',
      'yookassa',
    ])
    for (const preset of withLinks) {
      const filled = preset.keyUrl!.replace(/\{\{([a-zA-Z]+)\}\}/g, (_m, key: string) => {
        expect(preset.fields.map((f) => f.key)).toContain(key)
        return 'example.test'
      })
      expect(new URL(filled).protocol).toBe('https:')
      expect(preset.keySteps?.ru && preset.keySteps.en).toBeTruthy()
    }
  })

  it('are exposed only where known', () => {
    expect(publicPreset(presetById('stripe')!, 'en')).toMatchObject({
      keyUrl: 'https://dashboard.stripe.com/apikeys',
      keySteps: expect.stringContaining('restricted key'),
    })
    expect(publicPreset(presetById('ozon')!, 'ru')).not.toHaveProperty('keyUrl')
  })

  it('compiles the Bitrix24 template on OAuth without asking for the webhook', () => {
    const compiled = compileOAuthPreset(presetById('bitrix24')!, { portal: 'acme.bitrix24.ru' })
    expect(compiled.config.auth).toEqual({ kind: 'oauth2', client: 'bitrix24', paramName: 'auth' })
    expect(compiled.config.baseUrl).toBe('https://acme.bitrix24.ru/rest')
    expect(compiled.secrets).toEqual({})
    expect(() => compileOAuthPreset(presetById('stripe')!, {})).toThrow()
  })
})
