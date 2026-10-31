import type { ConnectorContext } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  clinikoBaseUrl,
  clinikoShardFromApiKey,
  createClinikoConnector,
  parseClinikoConfig,
} from './cliniko'
import { clinikoLink, FakeCliniko } from './cliniko.fake'
import type { JsonResponse, SafeRequest } from './http'

const ctx = (apiKey = 'valid-eu1'): ConnectorContext => ({
  workspaceId: 'ws',
  connectionId: 'conn',
  credentials: { apiKey },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-01-01T00:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
})

const ok = (body: unknown): JsonResponse => ({
  status: 200,
  headers: {},
  body,
  bytes: 1,
  durationMs: 1,
})

describe('Cliniko connector security and privacy boundaries', () => {
  it('derives a fixed Cliniko shard host from the API key and defaults legacy keys to au1', () => {
    expect(clinikoShardFromApiKey('example-secret-us1')).toBe('us1')
    expect(clinikoBaseUrl('example-secret-eu1').toString()).toBe('https://api.eu1.cliniko.com/v1/')
    expect(clinikoShardFromApiKey('legacy-secret-key')).toBe('au1')
  })

  it('rejects malformed API keys and page sizes outside Cliniko limits', () => {
    expect(() => clinikoShardFromApiKey('bad key us1')).toThrowError()
    expect(parseClinikoConfig({ pageSize: 0 }).ok).toBe(false)
    expect(parseClinikoConfig({ pageSize: 101 }).ok).toBe(false)
    expect(parseClinikoConfig({ pageSize: 100 })).toEqual({ ok: true, value: { pageSize: 100 } })
  })

  it('uses HTTP Basic with an empty password and never calls the patients endpoint', async () => {
    const api = new FakeCliniko()
    const booking = api.add('bookings', {
      starts_at: '2026-02-01T10:00:00.000Z',
      patient: clinikoLink('eu1', 'patients', '42'),
      practitioner: clinikoLink('eu1', 'practitioners', '7'),
      business: clinikoLink('eu1', 'businesses', '8'),
      appointment_type: clinikoLink('eu1', 'appointment_types', '9'),
      patient_name: 'Sensitive Name',
      notes: 'Sensitive free text',
      cancellation_note: 'Sensitive cancellation text',
    })
    api.add('businesses', { name: 'Clinic' })
    api.add('practitioners', { display_name: 'Doctor' })
    api.add('appointment_types', { name: 'Consultation' })

    const connector = createClinikoConnector({ config: { pageSize: 100 }, transport: api.transport })
    let cursor: string | null = null
    const events = []
    for (let guard = 0; guard < 20; guard += 1) {
      const batch = await connector.runIncrementalSync(ctx(), cursor)
      events.push(...batch.events)
      cursor = batch.nextCursor
      if (!batch.hasMore) break
    }

    expect(api.requests.some((request) => request.url.pathname.includes('/patients'))).toBe(false)
    const auth = api.requests[0]?.headers['Authorization']
    expect(auth).toBe(`Basic ${Buffer.from('valid-eu1:', 'utf8').toString('base64')}`)

    const patient = events.find((event) => event.providerEntityType === 'patient_ref')
    expect(patient?.providerEntityId).toBe('42')
    expect(patient?.payload).toEqual({ id: '42' })

    const rawBooking = events.find(
      (event) => event.providerEntityType === 'booking' && event.providerEntityId === booking.id,
    )
    expect(rawBooking?.payload).toMatchObject({
      patient_id: '42',
      practitioner_id: '7',
      business_id: '8',
      appointment_type_id: '9',
    })
    expect(JSON.stringify(rawBooking?.payload)).not.toMatch(
      /Sensitive Name|Sensitive free text|Sensitive cancellation|patient_name|notes|cancellation_note/i,
    )
  })

  it('does not force a single customer relation for group bookings with multiple patient ids', async () => {
    const api = new FakeCliniko()
    api.add('bookings', {
      starts_at: '2026-02-01T10:00:00.000Z',
      patient_ids: ['41', '42'],
    })
    const connector = createClinikoConnector({ config: { pageSize: 100 }, transport: api.transport })
    let cursor: string | null = null
    const events = []
    for (let guard = 0; guard < 20; guard += 1) {
      const batch = await connector.runIncrementalSync(ctx(), cursor)
      events.push(...batch.events)
      cursor = batch.nextCursor
      if (!batch.hasMore) break
    }
    expect(events.filter((event) => event.providerEntityType === 'patient_ref')).toHaveLength(2)
    const booking = events.find((event) => event.providerEntityType === 'booking')
    expect(booking?.payload).not.toHaveProperty('patient_id')
  })

  it('rejects provider pagination that changes resource path even on the same Cliniko shard', async () => {
    const requests: SafeRequest[] = []
    const connector = createClinikoConnector({
      config: { pageSize: 100 },
      transport: async (request) => {
        requests.push(request)
        if (request.url.pathname === '/v1/businesses')
          return ok({
            businesses: [],
            links: { next: 'https://api.eu1.cliniko.com/v1/patients?page=2' },
          })
        return ok({})
      },
    })
    await expect(connector.runIncrementalSync(ctx(), null)).rejects.toMatchObject({
      code: 'PROVIDER_SCHEMA_CHANGED',
    })
    expect(requests).toHaveLength(1)
  })
})
