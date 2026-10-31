import {
  createRawEnvelope,
  type ConnectorContext,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { FakeSemble } from './semble.fake'
import {
  SEMBLE_BOOKINGS_QUERY,
  SEMBLE_ENDPOINTS,
  SEMBLE_PRACTICE_QUERY,
  SEMBLE_PRODUCTS_QUERY,
  SEMBLE_USERS_QUERY,
  createSembleConnector,
  parseSembleConfig,
} from './semble'

const context = (token = 'valid-token'): ConnectorContext => ({
  workspaceId: 'ws-semble',
  connectionId: 'conn-semble',
  credentials: { token },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
})

function envelope(event: RawConnectorEvent) {
  const ctx = context()
  return createRawEnvelope({
    id: `raw-${event.providerEntityType}-${event.providerEntityId}`,
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: 'semble',
    providerVersion: '1.0.0',
    connectorVersion: '1.0.0',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

async function drain(
  connector: ReturnType<typeof createSembleConnector>,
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

describe('Semble production connector', () => {
  it('accepts only fixed production/sandbox environments and bounded AERA page size', () => {
    expect(parseSembleConfig({})).toEqual({
      ok: true,
      value: { environment: 'production', pageSize: 100 },
    })
    expect(parseSembleConfig({ environment: 'sandbox', pageSize: 1 }).ok).toBe(true)
    expect(parseSembleConfig({ environment: 'custom', pageSize: 100 }).ok).toBe(false)
    expect(parseSembleConfig({ environment: 'production', pageSize: 101 }).ok).toBe(false)
  })

  it('uses JSON POST to the fixed environment host with server-side x-token auth', async () => {
    const api = new FakeSemble()
    const connector = createSembleConnector({
      config: { environment: 'sandbox', pageSize: 100 },
      transport: api.transport,
    })
    await expect(connector.testConnection(context())).resolves.toMatchObject({ ok: true })
    const request = api.requests[0]
    expect(request?.url.toString()).toBe(SEMBLE_ENDPOINTS.sandbox)
    expect(request?.method).toBe('POST')
    expect(request?.contentType).toBe('json')
    expect(request?.headers['x-token']).toBe('valid-token')
    const body = JSON.parse(request!.body!) as Record<string, unknown>
    expect(body['query']).toBe(SEMBLE_PRACTICE_QUERY)
    expect(body['variables']).toEqual({})
  })

  it('minimizes sensitive data at the immutable GraphQL selection layer', () => {
    expect(SEMBLE_BOOKINGS_QUERY).toContain('patientId')
    expect(SEMBLE_BOOKINGS_QUERY).not.toMatch(
      /patient\s*\{|comments|videoUrl|cancellationReason|doctorName|metadata|price|invoice|payment/i,
    )
    expect(SEMBLE_USERS_QUERY).not.toMatch(
      /email|mobile|qualifications|registration|compliance|integrations|notifications|settings/i,
    )
    expect(SEMBLE_PRODUCTS_QUERY).not.toMatch(/price|cost|comments|supplier|metadata/i)
    expect(SEMBLE_PRACTICE_QUERY).not.toMatch(/address|paymentTypes|patientSharingMode|logo|branding/i)
  })

  it('allowlists provider rows again before RawConnectorEvent creation', async () => {
    const api = new FakeSemble()
    api.add('users', {
      id: 'user-sensitive',
      fullName: 'Dr Operational',
      email: 'private@example.test',
      mobile: '+441234',
      qualifications: ['private'],
    })
    api.add('products', {
      id: 'product-sensitive',
      name: 'Consultation',
      price: 999,
      cost: 100,
      comments: 'private product note',
      supplierName: 'private supplier',
    })
    api.add('bookings', {
      id: 'booking-sensitive',
      patientId: 'patient-42',
      doctor: { id: 'user-sensitive', email: 'private@example.test' },
      location: { id: 'room-1', address: 'private address' },
      appointment: { id: 'appt-type-1', title: 'Consultation', price: 999 },
      comments: 'private booking note',
      videoUrl: 'https://private.test',
      patient: { id: 'patient-42', email: 'patient@example.test' },
    })
    const connector = createSembleConnector({
      config: { environment: 'production', pageSize: 100 },
      transport: api.transport,
    })
    const result = await drain(connector, context(), null)
    const user = result.events.find((event) => event.providerEntityId === 'user-sensitive')
    const product = result.events.find((event) => event.providerEntityId === 'product-sensitive')
    const patient = result.events.find((event) => event.providerEntityId === 'patient-42')
    const booking = result.events.find((event) => event.providerEntityId === 'booking-sensitive')
    expect(user?.payload).toMatchObject({ id: 'user-sensitive', label: 'Dr Operational' })
    expect(product?.payload).toMatchObject({ id: 'product-sensitive', label: 'Consultation' })
    expect(patient?.payload).toEqual({ id: 'patient-42' })
    expect(booking?.payload).toMatchObject({
      id: 'booking-sensitive',
      patient_id: 'patient-42',
      doctor_id: 'user-sensitive',
      location_id: 'room-1',
      appointment_type_id: 'appt-type-1',
    })
    const raw = JSON.stringify([user?.payload, product?.payload, booking?.payload])
    expect(raw).not.toMatch(
      /private@example|\+441234|qualifications|999|private product|supplier|private booking|videoUrl|private address|patient@example/i,
    )
  })

  it('paginates users/bookings by page and products by stable cursor, then reads only deltas', async () => {
    const api = new FakeSemble()
    const user1 = api.add('users', { id: 'user-1' })
    api.add('users', { id: 'user-2' })
    api.add('users', { id: 'user-3' })
    api.add('products', { id: 'product-1' })
    api.add('products', { id: 'product-2' })
    api.add('products', { id: 'product-3' })
    const booking1 = api.add('bookings', { id: 'booking-1' })
    api.add('bookings', { id: 'booking-2' })
    api.add('bookings', { id: 'booking-3', patientId: 'patient-3' })

    const connector = createSembleConnector({
      config: { environment: 'production', pageSize: 2 },
      transport: api.transport,
    })
    const first = await drain(connector, context(), null)
    expect(api.requests.some((request) => request.body?.includes('"page":2'))).toBe(true)
    expect(
      api.requests.some((request) => request.body?.includes('"cursor":"product-2"')),
    ).toBe(true)
    expect(api.requests.every((request) => request.url.toString() === SEMBLE_ENDPOINTS.production)).toBe(
      true,
    )

    api.requests.length = 0
    api.update(user1, { role: 'Updated role' })
    api.update(booking1, { status: 'ARRIVED' })
    const second = await drain(connector, context(), first.cursor)
    expect(second.events.map((event) => event.providerEntityId).sort()).toEqual([
      'booking-1',
      'user-1',
    ])
    expect(api.requests.some((request) => request.body?.includes('"updatedAt"'))).toBe(true)
    expect(api.requests.some((request) => request.body?.includes('AeraSemblePractice'))).toBe(false)
  })

  it('preserves room id and site group id separately and maps booking relations deterministically', async () => {
    const api = new FakeSemble()
    api.add('users', { id: 'user-1', fullName: 'Dr One' })
    api.add('bookings', {
      id: 'booking-1',
      patientId: 'patient-1',
      doctor: { id: 'user-1' },
      location: { id: 'room-1' },
      appointment: { id: 'appt-type-1' },
      status: 'BOOKED',
    })
    const connector = createSembleConnector({
      config: { environment: 'production', pageSize: 100 },
      transport: api.transport,
    })
    const result = await drain(connector, context(), null)
    const location = result.events.find(
      (event) => event.providerEntityType === 'practice_location' && event.providerEntityId === 'room-1',
    )
    expect(location?.payload).toMatchObject({ id: 'room-1', group_id: 'site-1', label: 'Room 1' })
    const booking = result.events.find((event) => event.providerEntityId === 'booking-1')!
    const normalized = await connector.normalize({
      envelope: envelope(booking),
      payload: booking.payload,
    })
    expect(normalized[0]).toMatchObject({
      canonicalType: 'booking',
      nativeStatus: 'BOOKED',
      relations: {
        customer: { providerEntityType: 'patient_ref', providerEntityId: 'patient-1' },
        staff: { providerEntityType: 'user', providerEntityId: 'user-1' },
        location: { providerEntityType: 'practice_location', providerEntityId: 'room-1' },
        product: { providerEntityType: 'appointment_type', providerEntityId: 'appt-type-1' },
      },
    })
  })

  it('maps HTTP/GraphQL auth, scope, rate and schema failures without leaking provider detail', async () => {
    const api = new FakeSemble()
    const connector = createSembleConnector({
      config: { environment: 'production', pageSize: 100 },
      transport: api.transport,
    })
    await expect(connector.testConnection(context('invalid-token'))).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_INVALID',
    })
    await expect(connector.testConnection(context('expired-token'))).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_EXPIRED',
    })
    await expect(connector.testConnection(context('revoked-token'))).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_REVOKED',
    })
    await expect(connector.testConnection(context('scope-token'))).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_SCOPE_MISSING',
    })
    api.injectRateLimit()
    const rate = await connector.runIncrementalSync(context(), null).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(rate).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterSeconds: 5 })
  })
})
