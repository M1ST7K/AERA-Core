import {
  createGenericWebhookConnector,
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
} from '@aera/connector-generic-webhook'
import { createRawEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  buildGenericEvent,
  compileOAuthPreset,
  compilePreset,
  presetCatalog,
  PRESETS,
  presetById,
  publicPreset,
  REQUIRED_INTEGRATOR_PRESETS,
  type IntegratorPreset,
} from './index'

const SECRET = 'whsec-0123456789abcdef'
const NOW = '2026-10-01T12:00:00.000Z'

async function deliver(preset: IntegratorPreset, body: string, headers: Record<string, string>) {
  const connector = createGenericWebhookConnector({
    entityTypes: [...GENERIC_ENTITY_TYPES],
    verification: 'token',
  })
  const events = await connector.handleWebhook!(
    { credentials: { webhookSecret: SECRET } } as never,
    { headers, body, receivedAt: NOW },
  )
  return Promise.all(
    events.map(async (event) => {
      const [record] = await connector.normalize({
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
      })
      return record
    }),
  )
}

describe('required integration catalog', () => {
  it('contains every approved required system and excludes systems without a usable public route', () => {
    const ids = new Set(PRESETS.map((p) => p.id))
    for (const id of [
      'yandex_direct',
      'vk_ads',
      'google_ads',
      'meta_ads',
      'tiktok_ads',
      'avito_ads',
      'google_analytics_4',
      'mango_office',
      'sipuni',
      'zadarma',
      'telphin',
      'jivo',
      'wazzup',
      'umnico',
      'chat2desk',
      'talk_me',
      'unisender',
      'sendpulse',
      'dashamail',
      'altegio',
      'marquiz',
      'generic_webhook',
    ])
      expect(ids.has(id), id).toBe(true)

    for (const excluded of [
      'telegram_ads',
      'dikidi',
      'tochka',
      'modulbank',
      'sber_business',
      'alfa_business',
    ])
      expect(ids.has(excluded), excluded).toBe(false)
  })

  it('has unique ids and the expected method split', () => {
    expect(PRESETS).toHaveLength(72)
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length)
    const count = (method: string) => PRESETS.filter((p) => p.method === method).length
    expect({ native: count('native'), api: count('api'), integrator: count('integrator') }).toEqual({
      native: 2,
      api: 42,
      integrator: 28,
    })
    expect(presetCatalog().presets).toHaveLength(PRESETS.length)
  })

  it('documents every connection path without leaking internal templates', () => {
    for (const preset of PRESETS) {
      expect(preset.docsUrl, preset.id).toMatch(/^https:\/\//)
      expect(preset.reads.ru && preset.reads.en, preset.id).toBeTruthy()
      for (const field of preset.fields)
        expect(
          field.label.ru && field.label.en && field.help.ru && field.help.en,
          `${preset.id}.${field.key}`,
        ).toBeTruthy()

      if (preset.method === 'api')
        expect(
          preset.fields.some((field) => field.secret),
          preset.id,
        ).toBe(true)
      if (preset.method === 'integrator') {
        expect(preset.reason.ru && preset.reason.en, preset.id).toBeTruthy()
        expect(preset.integrators.length, preset.id).toBeGreaterThan(0)
        expect(preset.events.length, preset.id).toBeGreaterThan(0)
        for (const integrator of preset.integrators) expect(integrator.url).toMatch(/^https:\/\//)
      }

      const publicEntry = publicPreset(preset, 'ru')
      const serialized = JSON.stringify(publicEntry)
      for (const internal of ['"resources"', '"fieldMaps"', '"auth"', '"build"', '"discover"'])
        expect(serialized, `${preset.id}:${internal}`).not.toContain(internal)
    }
  })

  it('keeps all newly added integrator mappings structurally valid', () => {
    for (const preset of REQUIRED_INTEGRATOR_PRESETS) {
      expect(preset.method, preset.id).toBe('integrator')
      if (preset.method !== 'integrator') continue
      for (const event of preset.events) {
        expect(GENERIC_ENTITY_TYPES).toContain(event.entityType)
        expect(event.externalId.length, `${preset.id}.externalId`).toBeGreaterThan(0)
        expect(event.eventId.length, `${preset.id}.eventId`).toBeGreaterThan(0)
        expect(event.occurredAt.length, `${preset.id}.occurredAt`).toBeGreaterThan(0)
        expect(event.trigger.ru && event.trigger.en, `${preset.id}.trigger`).toBeTruthy()
      }
    }
  })
})

describe('direct connections', () => {
  it('compiles Umnico as a one-token read-only REST source', () => {
    const compiled = compilePreset(presetById('umnico')!, { apiKey: 'jwt-token' })
    expect(compiled.config.baseUrl).toBe('https://api.umnico.com')
    expect(compiled.config.auth).toEqual({
      kind: 'header_template',
      headerName: 'Authorization',
      template: 'Bearer {{secret:apiKey}}',
    })
    expect(compiled.secrets).toEqual({ apiKey: 'jwt-token' })
    expect(compiled.config.resources[0]).toMatchObject({
      path: '/v1.3/leads/all',
      updatedSinceParam: 'from',
      dateFormat: 'unix_ms',
      pageSize: 200,
    })
  })

  it('publishes the generic webhook as a real native connector', () => {
    const preset = presetById('generic_webhook')!
    expect(preset.method).toBe('native')
    if (preset.method !== 'native') throw new Error('generic_webhook must be native')
    expect(preset.connectorKey).toBe(GENERIC_WEBHOOK_KEY)
    expect(preset.entityTypes).toContain('marketing_performance')
  })

  it('still compiles the Bitrix24 template on OAuth without asking for the webhook', () => {
    const compiled = compileOAuthPreset(presetById('bitrix24')!, { portal: 'acme.bitrix24.ru' })
    expect(compiled.config.auth).toEqual({ kind: 'oauth2', client: 'bitrix24', paramName: 'auth' })
    expect(compiled.config.baseUrl).toBe('https://acme.bitrix24.ru/rest')
    expect(compiled.secrets).toEqual({})
    expect(() => compileOAuthPreset(presetById('stripe')!, {})).toThrow()
  })
})

describe('marketing performance webhook', () => {
  it('normalizes spend, impressions, clicks and conversions into a canonical fact', async () => {
    const preset = presetById('yandex_direct') as IntegratorPreset
    const event = buildGenericEvent(preset.events[0]!, {
      campaign_id: 'cmp-42',
      campaign_name: 'Search',
      period_start: '2026-10-09T00:00:00Z',
      period_end: '2026-10-10T00:00:00Z',
      impressions: 12000,
      clicks: 321,
      spend: '1234.56',
      currency: 'RUB',
      conversions: 17,
      conversion_value: '8000',
    })
    const [record] = await deliver(preset, JSON.stringify(event), { 'x-aera-token': SECRET })
    expect(record).toMatchObject({
      canonicalType: 'marketing_performance',
      source: { providerEntityId: 'cmp-42' },
      attributes: {
        campaignId: 'cmp-42',
        campaignName: 'Search',
        impressions: 12000,
        clicks: 321,
        spend: { amountMinor: 123456, currency: 'RUB' },
        conversions: 17,
        conversionValue: { amountMinor: 800000, currency: 'RUB' },
      },
    })
  })

  it('rejects a wrong or missing token', async () => {
    const preset = presetById('yandex_direct') as IntegratorPreset
    const body = JSON.stringify({
      event_id: '1',
      occurred_at: NOW,
      entity_type: 'marketing_performance',
      operation: 'updated',
      external_id: 'cmp',
      fields: {},
    })
    await expect(deliver(preset, body, { 'x-aera-token': 'wrong' })).rejects.toMatchObject({
      code: 'WEBHOOK_SIGNATURE_INVALID',
    })
    await expect(deliver(preset, body, {})).rejects.toMatchObject({
      code: 'WEBHOOK_SIGNATURE_INVALID',
    })
  })
})
