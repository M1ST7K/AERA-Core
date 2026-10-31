import {
  createRawEnvelope,
  type ConnectorContext,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  DENTAL4WEB_API_ORIGIN,
  DENTAL4WEB_CAPABILITIES,
  createDental4WebConnector,
  dental4WebLocalToIso,
  parseDental4WebConfig,
  projectDental4WebRecord,
  type Dental4WebTransport,
} from './dental4web'
import type { JsonResponse, SafeRequest } from './http'

const context = (apiKey = 'secret'): ConnectorContext => ({
  workspaceId: 'ws-dental4web',
  connectionId: 'conn-dental4web',
  credentials: { apiKey },
  config: {},
  historyFrom: '2026-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
})

function envelope(event: RawConnectorEvent) {
  const ctx = context()
  return createRawEnvelope({
    id: `raw-${event.providerEntityType}-${event.providerEntityId}`,
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: 'dental4web',
    providerVersion: '1.0.0',
    connectorVersion: '1.0.0',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): JsonResponse {
  return {
    status,
    headers,
    body,
    bytes: JSON.stringify(body).length,
    durationMs: 1,
  }
}

type Row = Record<string, unknown>

class FakeCentaur {
  readonly requests: SafeRequest[] = []
  readonly rows: Record<string, Row[]> = {
    practitioners: [],
    locations: [],
    items: [],
    appointments: [],
    'appointments/cancelled': [],
  }
  private failure: 'rate' | 'network' | null = null

  transport: Dental4WebTransport = async (request) => {
    this.requests.push(request)
    if (this.failure === 'rate') {
      this.failure = null
      return jsonResponse(null, 429, { 'retry-after': '7' })
    }
    if (this.failure === 'network') {
      this.failure = null
      throw new Error('network down')
    }
    const path = request.url.pathname.replace('/api/v1/', '')
    const page = Number(request.url.searchParams.get('page') ?? '1')
    const perPage = Number(request.url.searchParams.get('per_page') ?? '100')
    const source = this.rows[path] ?? []
    const start = (page - 1) * perPage
    const data = source.slice(start, start + perPage)
    const totalPages = Math.max(1, Math.ceil(source.length / perPage))
    return jsonResponse({
      status: 'success',
      message: 'ok',
      data,
      pagination: {
        page,
        per_page: perPage,
        total_rows: source.length,
        total_pages: totalPages,
      },
    })
  }

  rateLimit() {
    this.failure = 'rate'
  }

  networkFailure() {
    this.failure = 'network'
  }
}

async function drain(
  connector: ReturnType<typeof createDental4WebConnector>,
  ctx: ConnectorContext,
  cursor: string | null,
) {
  const events: RawConnectorEvent[] = []
  let next = cursor
  for (let guard = 0; guard < 100; guard += 1) {
    const batch = await connector.runIncrementalSync(ctx, next)
    events.push(...batch.events)
    next = batch.nextCursor
    if (!batch.hasMore) return { events, cursor: next }
  }
  throw new Error('sync did not finish')
}

describe('Dental4Windows / Dental4Web production connector', () => {
  it('validates org scope and bounded page size', () => {
    expect(parseDental4WebConfig({ orgId: 'Sandbox' })).toEqual({
      ok: true,
      value: { orgId: 'Sandbox', pageSize: 100 },
    })
    expect(parseDental4WebConfig({ orgId: 'Clinic-42', pageSize: 500 }).ok).toBe(true)
    expect(parseDental4WebConfig({ orgId: '', pageSize: 100 }).ok).toBe(false)
    expect(parseDental4WebConfig({ orgId: 'Clinic\nX', pageSize: 100 }).ok).toBe(false)
    expect(parseDental4WebConfig({ orgId: 'Clinic', pageSize: 501 }).ok).toBe(false)
  })

  it('converts Centaur local wall-clock timestamps with Australia/Sydney DST', () => {
    expect(dental4WebLocalToIso('2026-06-04 11:00:00')).toBe('2026-06-04T01:00:00.000Z')
    expect(dental4WebLocalToIso('2026-12-04 11:00:00')).toBe('2026-12-04T00:00:00.000Z')
    expect(dental4WebLocalToIso('not-a-date')).toBeUndefined()
  })

  it('uses only the fixed Centaur host and required server-side headers', async () => {
    const fake = new FakeCentaur()
    const connector = createDental4WebConnector({
      config: { orgId: 'Sandbox', pageSize: 100 },
      transport: fake.transport,
    })
    await expect(connector.testConnection(context())).resolves.toMatchObject({ ok: true })
    const [request] = fake.requests
    expect(request?.url.origin).toBe(DENTAL4WEB_API_ORIGIN)
    expect(request?.url.pathname).toBe('/api/v1/practitioners')
    expect(request?.headers).toMatchObject({
      'x-api-key': 'secret',
      'org-id': 'Sandbox',
      Accept: 'application/json',
    })
    expect(connector.authStrategy).toEqual({ kind: 'static_token', fields: ['apiKey'] })
  })

  it('declares no payment/revenue or webhook capability in v1', () => {
    expect(DENTAL4WEB_CAPABILITIES).toMatchObject({
      patients: true,
      practitioners: true,
      locations: true,
      services: true,
      appointments: true,
      payments: false,
      verifiedRevenue: false,
      polling: true,
      historicalSync: true,
      incrementalSync: true,
      webhooks: false,
    })
  })

  it('minimizes appointment wire records before raw ingestion', () => {
    const event = projectDental4WebRecord(
      'appointments',
      {
        appointment_id: 10,
        appointment_status: 'Booked',
        patient_id: 20,
        practitioner_id: 30,
        location_id: 40,
        appointment_date: '2026-12-04',
        start_time: '11:00:00',
        updated_date: '2026-12-01 09:30:00',
        appointment_type: 'Sensitive free text',
        notes: 'Private clinical note',
        patient_name: 'Sensitive Name',
        phone: '+61123456789',
        email: 'patient@example.test',
        treatment: 'Private treatment',
      },
      context(),
    )
    expect(event?.payload).toEqual({
      id: '10',
      updated_at_local: '2026-12-01 09:30:00.000',
      status: 'Booked',
      patient_id: '20',
      practitioner_id: '30',
      location_id: '40',
      starts_at_local: '2026-12-04 11:00:00.000',
    })
    expect(event?.occurredAt).toBe('2026-12-04T00:00:00.000Z')
    expect(JSON.stringify(event?.payload)).not.toMatch(
      /Sensitive|clinical|patient_name|phone|email|treatment|appointment_type/i,
    )
  })

  it('syncs paginated references and appointment deltas without patient or financial endpoints', async () => {
    const fake = new FakeCentaur()
    fake.rows.practitioners.push(
      { practitioner_id: 1, full_name: 'Dr A', updated_date: '2026-10-20 10:00:00' },
      { practitioner_id: 2, full_name: 'Dr B', updated_date: '2026-10-20 10:00:01' },
      { practitioner_id: 3, full_name: 'Dr C', updated_date: '2026-10-20 10:00:02' },
    )
    fake.rows.locations.push({
      location_id: 10,
      location_name: 'Main',
      address: 'must be dropped',
      phone: 'must be dropped',
      updated_date: '2026-10-20 10:01:00',
    })
    fake.rows.items.push({ item_code: '014', description: 'Consultation' })
    fake.rows.appointments.push({
      appointment_id: 100,
      appointment_status: 'Booked',
      patient_id: 200,
      practitioner_id: 1,
      location_id: 10,
      appointment_date: '2026-10-31',
      start_time: '10:00:00',
      updated_date: '2026-10-30 09:00:00',
      notes: 'must never enter raw payload',
    })

    const connector = createDental4WebConnector({
      config: { orgId: 'Sandbox', pageSize: 2 },
      transport: fake.transport,
    })
    const first = await drain(connector, context(), null)
    expect(first.events.some((event) => event.providerEntityType === 'appointment')).toBe(true)
    expect(fake.requests.some((request) => request.url.pathname.includes('/patients'))).toBe(false)
    expect(
      fake.requests.some((request) => /financial|receipt|transaction/i.test(request.url.pathname)),
    ).toBe(false)
    const appointmentRequest = fake.requests.find(
      (request) => request.url.pathname === '/api/v1/appointments',
    )
    expect(appointmentRequest?.url.searchParams.get('mode')).toBe('1')
    expect(appointmentRequest?.url.searchParams.has('include_deleted')).toBe(false)
    expect(appointmentRequest?.url.searchParams.has('deleted')).toBe(false)

    fake.requests.length = 0
    fake.rows.appointments.push({
      appointment_id: 101,
      appointment_status: 'Arrived',
      patient_id: 201,
      practitioner_id: 2,
      location_id: 10,
      appointment_date: '2026-10-31',
      start_time: '11:00:00',
      updated_date: '2026-10-30 09:05:00',
    })
    const second = await drain(connector, context(), first.cursor)
    expect(second.events.map((event) => event.providerEntityId)).toEqual(['101'])
    expect(fake.requests.some((request) => request.url.pathname === '/api/v1/practitioners')).toBe(false)
  })

  it('uses the dedicated cancelled appointments endpoint and normalizes cancellation state', async () => {
    const fake = new FakeCentaur()
    fake.rows['appointments/cancelled'].push({
      appointment_id: 300,
      patient_id: 301,
      practitioner_id: 302,
      location_id: 303,
      cancel_date: '2026-10-30 15:45:00',
      cancel_type: 'Patient requested',
    })
    const connector = createDental4WebConnector({
      config: { orgId: 'Sandbox', pageSize: 100 },
      transport: fake.transport,
    })
    const result = await drain(connector, context(), null)
    const cancelled = result.events.find((event) => event.providerEntityId === '300')
    expect(cancelled?.payload).toMatchObject({ status: 'cancelled', patient_id: '301' })
    expect(cancelled?.payload).not.toHaveProperty('cancel_type')
    const [customer, booking] = await connector.normalize({
      envelope: envelope(cancelled!),
      payload: cancelled!.payload,
    })
    expect(customer).toMatchObject({
      canonicalType: 'customer',
      attributes: { displayLabel: 'Dental4Web Patient #301' },
    })
    expect(booking).toMatchObject({ canonicalType: 'booking', nativeStatus: 'cancelled' })
  })

  it('maps Centaur rate limits to retryable connector errors', async () => {
    const fake = new FakeCentaur()
    fake.rateLimit()
    const connector = createDental4WebConnector({
      config: { orgId: 'Sandbox', pageSize: 100 },
      transport: fake.transport,
    })
    const error = await connector.runIncrementalSync(context(), null).then(
      () => undefined,
      (value: unknown) => value,
    )
    expect(error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterSeconds: 7 })
  })

  it('fails authentication when the server-side API key is absent', async () => {
    const connector = createDental4WebConnector({
      config: { orgId: 'Sandbox', pageSize: 100 },
      transport: new FakeCentaur().transport,
    })
    await expect(connector.testConnection(context(''))).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_INVALID',
    })
  })
})
