import type { ConnectorContext, ConnectorCredentials, RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  DRCHRONO_API_BASE,
  DRCHRONO_CAPABILITIES,
  createDrChronoConnector,
  parseDrChronoConfig,
} from './drchrono'
import { FakeDrChrono } from './drchrono.fake'

const NOW = new Date('2026-10-31T12:00:00.000Z')
const context = (
  credentials: ConnectorCredentials = {
    accessToken: 'valid-access',
    oauthLifecycle: 'access_only',
  },
): ConnectorContext => ({
  workspaceId: 'ws-drchrono-test',
  connectionId: 'conn-drchrono-test',
  credentials,
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => NOW,
  logger: { info() {}, warn() {}, error() {} },
})

async function drain(
  connector: ReturnType<typeof createDrChronoConnector>,
  ctx: ConnectorContext,
  cursor: string,
): Promise<{ events: RawConnectorEvent[]; cursor: string }> {
  const events: RawConnectorEvent[] = []
  let next = cursor
  for (let page = 0; page < 200; page += 1) {
    const batch = await connector.runIncrementalSync(ctx, next)
    events.push(...batch.events)
    next = batch.nextCursor
    if (!batch.hasMore) return { events, cursor: next }
  }
  throw new Error('DrChrono test scan did not finish')
}

function header(
  headers: Readonly<Record<string, string>>,
  name: string,
): string {
  const wanted = name.toLowerCase()
  return Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1] ?? ''
}

describe('DrChrono connector', () => {
  it('accepts only bounded fixed-host configuration and declares the privacy-safe capability set', () => {
    expect(parseDrChronoConfig({})).toEqual({ ok: true, value: { pageSize: 100 } })
    expect(parseDrChronoConfig({ pageSize: 1 }).ok).toBe(true)
    expect(parseDrChronoConfig({ pageSize: 200 }).ok).toBe(true)
    expect(parseDrChronoConfig({ pageSize: 0 }).ok).toBe(false)
    expect(parseDrChronoConfig({ pageSize: 201 }).ok).toBe(false)
    expect(DRCHRONO_CAPABILITIES).toMatchObject({
      patients: true,
      practitioners: true,
      locations: true,
      services: true,
      appointments: true,
      payments: false,
      invoices: false,
      webhooks: false,
    })
  })

  it('uses fixed DrChrono endpoints and the minimal read-only appointment query', async () => {
    const api = new FakeDrChrono()
    api.add('doctors')
    api.add('offices')
    api.add('appointment_profiles')
    api.add('appointments')
    const connector = createDrChronoConnector({ config: { pageSize: 25 }, transport: api.transport })
    const initial = await connector.startInitialSync(context())
    await drain(connector, context(), initial.cursor)

    expect(api.requests.every((request) => request.url.origin === DRCHRONO_API_BASE)).toBe(true)
    const appointment = api.requests.find((request) => request.url.pathname === '/api/appointments')
    expect(appointment).toBeDefined()
    expect(appointment!.url.searchParams.get('since')).toBe('2025-01-01T00:00:00.000Z')
    expect(appointment!.url.searchParams.get('show_archived')).toBe('true')
    expect(appointment!.url.searchParams.get('exclude_membership')).toBe('true')
    expect(appointment!.url.searchParams.get('verbose')).toBe('false')
    expect(appointment!.url.searchParams.has('ignore_virtual')).toBe(false)
    expect(api.requests.some((request) => /\/api\/patients/.test(request.url.pathname))).toBe(false)
    expect(header(appointment!.headers, 'Authorization')).toBe('Bearer valid-access')
  })

  it('allowlist-projects broad provider objects before RawConnectorEvent', async () => {
    const api = new FakeDrChrono()
    api.add('doctors', {
      id: 1,
      first_name: 'Ada',
      last_name: 'Doctor',
      specialty: 'Dermatology',
      email: 'doctor@private.test',
      phone: '+15551234567',
      npi_number: 'private-npi',
      profile_picture: 'private-image',
    })
    api.add('offices', {
      id: 2,
      name: 'Main Office',
      doctor: 1,
      address: 'private street',
      city: 'private city',
      phone_number: 'private phone',
      fax_number: 'private fax',
      exam_rooms: [{ name: 'secret room' }],
    })
    api.add('appointment_profiles', {
      id: 3,
      name: 'Consultation',
      duration: 45,
      reason: 'private reason',
      color: '#secret',
      billing_profile: 999,
    })
    api.add('appointments', {
      id: 4,
      patient: 9001,
      doctor: 1,
      office: 2,
      profile: 3,
      notes: 'must never reach AERA',
      reason: 'private symptom',
      clinical_note: { text: 'private clinical note' },
      icd10_codes: ['Z00.00'],
      insurance: { id: 'private insurance' },
      custom_vitals: { pulse: 70 },
      custom_fields: [{ value: 'private custom field' }],
      billing_status: 'private billing status',
    })
    const connector = createDrChronoConnector({ config: { pageSize: 2 }, transport: api.transport })
    const initial = await connector.startInitialSync(context())
    const result = await drain(connector, context(), initial.cursor)
    const appointment = result.events.find(
      (event) => event.providerEntityType === 'appointment' && event.providerEntityId === '4',
    )
    const patient = result.events.find(
      (event) => event.providerEntityType === 'patient_ref' && event.providerEntityId === '9001',
    )
    expect(patient?.payload).toEqual({ id: '9001' })
    expect(appointment?.payload).toMatchObject({
      id: '4',
      patient_id: '9001',
      doctor_id: '1',
      office_id: '2',
      profile_id: '3',
    })
    const raw = JSON.stringify(result.events)
    for (const forbidden of [
      'private.test',
      'must never reach AERA',
      'private symptom',
      'private clinical note',
      'Z00.00',
      'private insurance',
      'private custom field',
      'private billing status',
      'private street',
      'private phone',
      'private-npi',
    ])
      expect(raw).not.toContain(forbidden)
  })

  it('uses an inclusive updated_at watermark with same-id dedupe and skips reference snapshots within the same day', async () => {
    const api = new FakeDrChrono()
    api.add('doctors', { id: 1 })
    api.add('offices', { id: 1 })
    api.add('appointment_profiles', { id: 1 })
    const firstRow = api.add('appointments', { id: 1, patient: undefined })
    api.add('appointments', { id: 2, patient: undefined })
    const connector = createDrChronoConnector({ config: { pageSize: 1 }, transport: api.transport })
    const initial = await connector.startInitialSync(context())
    const first = await drain(connector, context(), initial.cursor)
    const requestsAfterInitial = api.requests.length

    api.update(firstRow, { status: 'Complete' })
    const second = await drain(connector, context(), first.cursor)
    expect(
      second.events.filter((event) => event.providerEntityType === 'appointment').map((event) => event.providerEntityId),
    ).toEqual(['1'])
    expect(second.events.some((event) => event.providerEntityType === 'doctor')).toBe(false)
    const incrementalRequests = api.requests.slice(requestsAfterInitial)
    expect(incrementalRequests.every((request) => request.url.pathname === '/api/appointments')).toBe(true)
    expect(incrementalRequests[0]!.url.searchParams.get('since')).toBeTruthy()
  })

  it('rejects provider pagination that attempts to send the bearer token off-origin', async () => {
    const api = new FakeDrChrono()
    api.add('doctors', { id: 1 })
    api.add('doctors', { id: 2 })
    api.poisonNext('https://evil.example/steal')
    const connector = createDrChronoConnector({ config: { pageSize: 1 }, transport: api.transport })
    const initial = await connector.startInitialSync(context())
    await expect(connector.runIncrementalSync(context(), initial.cursor)).rejects.toMatchObject({
      code: 'PROVIDER_SCHEMA_CHANGED',
    })
    expect(api.requests.some((request) => request.url.origin === 'https://evil.example')).toBe(false)
  })

  it('reuses the shared OAuth lifecycle for expired tokens and persists the rotated pair first', async () => {
    const api = new FakeDrChrono()
    api.accessToken = 'expired-local-access'
    api.refreshToken = 'valid-refresh'
    api.add('doctors')
    let stored: ConnectorCredentials = {
      accessToken: 'expired-local-access',
      refreshToken: 'valid-refresh',
      expiresAt: '2026-10-31T10:00:00.000Z',
    }
    const ctx: ConnectorContext = {
      ...context(stored),
      credentialStore: {
        async load() {
          return stored
        },
        async save(credentials) {
          stored = credentials
        },
      },
    }
    const connector = createDrChronoConnector({
      config: { pageSize: 10 },
      transport: api.transport,
      oauth: {
        clientId: 'server-client-id',
        clientSecret: 'server-client-secret',
        redirectUri: 'https://aera.example/oauth/callback',
        tokenUrl: 'https://app.drchrono.com/o/token/',
        tokenRequest: 'form',
        clientAuth: 'body',
      },
    })
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({ ok: true })
    expect(stored['accessToken']).toMatch(/^refreshed-/)
    expect(stored['refreshToken']).toMatch(/^refresh-/)
    const tokenRequest = api.requests.find((request) => request.url.pathname === '/o/token/')
    expect(tokenRequest?.method).toBe('POST')
    const form = new URLSearchParams(tokenRequest?.body ?? '')
    expect(form.get('grant_type')).toBe('refresh_token')
    expect(form.get('client_id')).toBe('server-client-id')
    expect(form.get('client_secret')).toBe('server-client-secret')
  })
})
