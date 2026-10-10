import {
  createGenericWebhookConnector,
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
} from '@aera/connector-generic-webhook'
import { createRawEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  buildGenericEvent,
  compilePreset,
  integratorSteps,
  PRESETS,
  presetById,
  REQUIRED_INTEGRATOR_PRESETS,
  type IntegratorPreset,
} from './index'

const SECRET = 'whsec-required-integrations'
const NOW = '2026-10-10T12:00:00.000Z'

async function deliver(preset: IntegratorPreset, body: string, headers: Record<string, string>) {
  const connector = createGenericWebhookConnector({
    entityTypes: [...GENERIC_ENTITY_TYPES],
    verification: 'token',
  })
  const events = await connector.handleWebhook!(
    { credentials: { webhookSecret: SECRET } } as never,
    { headers, body, receivedAt: NOW },
  )
  const records = []
  for (const event of events) {
    const normalized = await connector.normalize({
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
    records.push(...normalized)
  }
  return records
}

describe('required integration catalog', () => {
  it('contains every approved required system and excludes non-usable routes', () => {
    const ids = new Set(PRESETS.map((preset) => preset.id))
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

  it('keeps all newly added integrator mappings structurally valid', () => {
    for (const preset of REQUIRED_INTEGRATOR_PRESETS) {
      expect(preset.method, preset.id).toBe('integrator')
      if (preset.method !== 'integrator') continue
      expect(preset.integrators.length, preset.id).toBeGreaterThan(0)
      expect(preset.events.length, preset.id).toBeGreaterThan(0)
      for (const event of preset.events) {
        expect(GENERIC_ENTITY_TYPES).toContain(event.entityType)
        expect(event.externalId.length, `${preset.id}.externalId`).toBeGreaterThan(0)
        expect(event.eventId.length, `${preset.id}.eventId`).toBeGreaterThan(0)
        expect(event.occurredAt.length, `${preset.id}.occurredAt`).toBeGreaterThan(0)
        expect(event.trigger.ru && event.trigger.en, `${preset.id}.trigger`).toBeTruthy()
      }
    }
  })

  it('uses provider triggers for ad spend and schedules only provider report actions', () => {
    const direct = presetById('yandex_direct') as IntegratorPreset
    const ga4 = presetById('google_analytics_4') as IntegratorPreset
    const avito = presetById('avito_ads') as IntegratorPreset
    const sipuni = presetById('sipuni') as IntegratorPreset
    expect(integratorSteps(direct, 'ru')[1]).toContain('с триггером Яндекс Директ')
    expect(integratorSteps(direct, 'en')[1]).toContain('Campaign and ad statistics')
    expect(integratorSteps(ga4, 'ru')[1]).toContain('по расписанию')
    expect(integratorSteps(avito, 'en')[1]).toContain('scheduled automation')
    expect(integratorSteps(sipuni, 'ru')[1]).toContain('с триггером Sipuni')
  })

  it('keeps both TikTok spend and lead-generation sources with canonical created status', () => {
    const tiktok = presetById('tiktok_ads') as IntegratorPreset
    expect(tiktok.reads.ru).toContain('Расходы')
    expect(tiktok.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityType: 'marketing_performance',
          sourceKind: 'trigger',
          trigger: expect.objectContaining({ ru: 'Расходы на рекламу (Бета)' }),
        }),
        expect.objectContaining({
          entityType: 'lead',
          sourceKind: 'trigger',
          trigger: expect.objectContaining({ ru: 'Лид создан' }),
          constants: expect.objectContaining({ status: 'created' }),
        }),
      ]),
    )
    expect(tiktok.statusMaps?.lead).toMatchObject({ created: 'created' })
  })
})

describe('direct required connections', () => {
  it('compiles Umnico as a one-token read-only source', () => {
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

  it('publishes any-system webhook as a real native connector with declared entity types', () => {
    const preset = presetById('generic_webhook')!
    expect(preset.method).toBe('native')
    if (preset.method !== 'native') throw new Error('generic_webhook must be native')
    expect(preset.connectorKey).toBe(GENERIC_WEBHOOK_KEY)
    expect(preset.entityTypes).toContain('marketing_performance')
    const entityTypesField = preset.fields.find((field) => field.key === 'entityTypes')
    expect(entityTypesField).toBeDefined()
    expect(entityTypesField?.optional).not.toBe(true)
  })
})

describe('marketing performance webhook', () => {
  it('normalizes spend, impressions, clicks and conversions', async () => {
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
      source: {
        providerEntityId:
          'cmp-42:::2026-10-09T00:00:00Z:2026-10-10T00:00:00Z',
      },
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

  it('keeps sibling ad rows distinct inside one campaign period', () => {
    const preset = presetById('yandex_direct') as IntegratorPreset
    const mapping = preset.events[0]!
    const base = {
      campaign_id: 'cmp-42',
      period_start: '2026-10-09T00:00:00Z',
      period_end: '2026-10-10T00:00:00Z',
    }
    const first = buildGenericEvent(mapping, { ...base, ad_group_id: 'g1', ad_id: 'ad-1' })
    const second = buildGenericEvent(mapping, { ...base, ad_group_id: 'g1', ad_id: 'ad-2' })
    expect(first.event_id).not.toBe(second.event_id)
    expect(first.external_id).not.toBe(second.external_id)
  })

  it('normalizes email events without inventing spend facts', async () => {
    const preset = presetById('sendpulse') as IntegratorPreset
    const open = preset.events.find((event) => event.trigger.ru === 'Открытие рассылки')!
    const event = buildGenericEvent(open, {
      event_id: 'open-1',
      occurred_at: NOW,
      campaign_id: 'mail-42',
      campaign_name: 'October newsletter',
    })
    const [record] = await deliver(preset, JSON.stringify(event), { 'x-aera-token': SECRET })
    expect(record).toMatchObject({
      canonicalType: 'marketing_performance',
      source: { providerEntityId: 'open-1' },
      attributes: {
        eventType: 'email_open',
        campaignId: 'mail-42',
        campaignName: 'October newsletter',
      },
    })
    expect(record?.attributes).not.toHaveProperty('spend')
  })

  it('drops unsafe numeric counters instead of persisting rounded values', async () => {
    const preset = presetById('yandex_direct') as IntegratorPreset
    const event = buildGenericEvent(preset.events[0]!, {
      campaign_id: 'cmp-safe',
      period_start: '2026-10-09T00:00:00Z',
      period_end: '2026-10-10T00:00:00Z',
      impressions: '9007199254740993',
    })
    const [record] = await deliver(preset, JSON.stringify(event), { 'x-aera-token': SECRET })
    expect(record?.attributes).not.toHaveProperty('impressions')
  })

  it('rejects an invalid webhook token', async () => {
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
  })
})
