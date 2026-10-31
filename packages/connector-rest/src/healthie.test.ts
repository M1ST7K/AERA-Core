import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  HEALTHIE_APPOINTMENTS_QUERY,
  HEALTHIE_APPOINTMENT_TYPES_QUERY,
  HEALTHIE_LOCATIONS_QUERY,
  HEALTHIE_PROVIDERS_QUERY,
  createHealthieConnector,
  parseHealthieConfig,
} from './healthie'
import { FakeHealthie } from './healthie.fake'

const NOW = new Date('2026-10-31T12:00:00.000Z')
const context = (
  apiKey = 'valid-key',
  authorizationShard?: string,
  now: () => Date = () => NOW,
): ConnectorContext => ({
  workspaceId: 'ws-healthie-test',
  connectionId: 'conn-healthie-test',
  credentials: {
    apiKey,
    ...(authorizationShard ? { authorizationShard } : {}),
  },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now,
  logger: { info() {}, warn() {}, error() {} },
})

async function drain(
  connector: ReturnType<typeof createHealthieConnector>,
  ctx: ConnectorContext,
  cursor: string,
): Promise<{ events: RawConnectorEvent[]; cursor: string }> {
  const events: RawConnectorEvent[] = []
  let next = cursor
  for (let page = 0; page < 100; page += 1) {
    const batch = await connector.runIncrementalSync(ctx, next)
    events.push(...batch.events)
    next = batch.nextCursor
    if (!batch.hasMore) return { events, cursor: next }
  }
  throw new Error('Healthie test scan did not finish')
}

function requestHeader(request: { headers: Readonly<Record<string, string>> }, name: string): string {
  const wanted = name.toLowerCase()
  return Object.entries(request.headers).find(([key]) => key.toLowerCase() === wanted)?.[1] ?? ''
}

describe('Healthie connector', () => {
  it('validates only fixed environments and bounded page sizes', () => {
    expect(parseHealthieConfig({})).toEqual({
      ok: true,
      value: { environment: 'production', pageSize: 50 },
    })
    expect(parseHealthieConfig({ environment: 'sandbox', pageSize: 1 }).ok).toBe(true)
    expect(parseHealthieConfig({ environment: 'https://evil.test/graphql' }).ok).toBe(false)
    expect(parseHealthieConfig({ pageSize: 51 }).ok).toBe(false)
  })

  it('uses fixed sandbox POST auth and keeps AuthorizationShard optional/server-side', async () => {
    const api = new FakeHealthie()
    api.add('providers', { id: 'provider-auth' })
    const connector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 25 },
      transport: api.transport,
    })
    const result = await connector.testConnection(context('valid-key', 'shard-secret'))
    expect(result.ok).toBe(true)
    const request = api.requests[0]!
    expect(request.url.toString()).toBe('https://staging-api.gethealthie.com/graphql')
    expect(request.method).toBe('POST')
    expect(requestHeader(request, 'Authorization')).toBe('Basic valid-key')
    expect(requestHeader(request, 'AuthorizationSource')).toBe('API')
    expect(requestHeader(request, 'AuthorizationShard')).toBe('shard-secret')

    const withoutShard = new FakeHealthie()
    withoutShard.add('providers')
    const noShardConnector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 25 },
      transport: withoutShard.transport,
    })
    expect((await noShardConnector.testConnection(context())).ok).toBe(true)
    expect(requestHeader(withoutShard.requests[0]!, 'AuthorizationShard')).toBe('')
  })

  it('locks GraphQL field selection before RawConnectorEvent and excludes clinical/finance/contact data', () => {
    const operations = [
      HEALTHIE_PROVIDERS_QUERY,
      HEALTHIE_APPOINTMENT_TYPES_QUERY,
      HEALTHIE_LOCATIONS_QUERY,
      HEALTHIE_APPOINTMENTS_QUERY,
    ].join('\n')
    for (const forbidden of [
      /\bemail\b/i,
      /\bphone/i,
      /\baddress\b/i,
      /\bdate_of_birth\b/i,
      /\bnotes\b/i,
      /\breason\b/i,
      /\btranscripts?\b/i,
      /\bform_answer/i,
      /\bdiagnos/i,
      /\bprescription/i,
      /\blab_/i,
      /\bdocument/i,
      /\bconversation/i,
      /\brequested_payment/i,
      /\binvoice/i,
      /\bbilling/i,
      /\bzoom_/i,
      /\bexternal_video/i,
      /\bpatient\s*\{/i,
    ])
      expect(operations).not.toMatch(forbidden)
  })

  it('paginates all resources, pseudonymizes patient relation and drops response extras', async () => {
    const api = new FakeHealthie()
    for (let index = 1; index <= 3; index += 1) {
      api.add('providers', {
        id: `provider-${index}`,
        full_name: `Provider ${index}`,
        email: `provider${index}@private.test`,
      })
      api.add('appointment_types', {
        id: `type-${index}`,
        name: `Type ${index}`,
        metadata: 'private metadata',
      })
      api.add('locations', {
        id: `location-${index}`,
        location: `Room ${index}`,
        address: 'private address',
      })
    }
    api.add('appointments', {
      id: 'appointment-private',
      user_id: 9001,
      other_party_id: 'provider-1',
      appointment_type_id: 'type-1',
      appointment_location_id: 'location-1',
      notes: 'must never reach AERA',
      reason: 'must never reach AERA',
      requested_payment: { amount: 999 },
      user: { email: 'patient@private.test' },
    })
    const connector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 2 },
      transport: api.transport,
    })
    const initial = await connector.startInitialSync(context())
    const result = await drain(connector, context(), initial.cursor)
    const appointment = result.events.find(
      (event) => event.providerEntityType === 'appointment' && event.providerEntityId === 'appointment-private',
    )
    const patient = result.events.find(
      (event) => event.providerEntityType === 'patient_ref' && event.providerEntityId === '9001',
    )
    expect(patient?.payload).toEqual({ id: '9001' })
    expect(appointment?.payload).toMatchObject({
      id: 'appointment-private',
      patient_id: '9001',
      provider_id: 'provider-1',
      appointment_type_id: 'type-1',
      location_id: 'location-1',
    })
    expect(JSON.stringify(result.events)).not.toContain('private.test')
    expect(JSON.stringify(result.events)).not.toContain('must never reach AERA')
    expect(JSON.stringify(result.events)).not.toContain('requested_payment')
    expect(api.requests.filter((request) => request.body?.includes('AeraHealthieAppointmentTypes')).length).toBe(2)
  })

  it('finds an old appointment modified after initial sync even when its appointment date is outside initial history window', async () => {
    const api = new FakeHealthie()
    api.add('providers')
    api.add('appointment_types')
    api.add('locations')
    const current = api.add('appointments', {
      id: 'appointment-current',
      user_id: undefined,
      date: '2026-10-01T10:00:00.000Z',
      end: '2026-10-01T11:00:00.000Z',
    })
    const old = api.add('appointments', {
      id: 'appointment-old',
      user_id: undefined,
      date: '2020-01-01T10:00:00.000Z',
      end: '2020-01-01T11:00:00.000Z',
    })
    const connector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 2 },
      transport: api.transport,
    })
    const ctx = context()
    const initial = await connector.startInitialSync(ctx)
    const first = await drain(connector, ctx, initial.cursor)
    expect(first.events.some((event) => event.providerEntityId === String(current['id']))).toBe(true)
    expect(first.events.some((event) => event.providerEntityId === String(old['id']))).toBe(false)

    api.update(old, { pm_status: 'Occurred' })
    const incremental = await drain(connector, ctx, first.cursor)
    const changed = incremental.events.find(
      (event) => event.providerEntityType === 'appointment' && event.providerEntityId === 'appointment-old',
    )
    expect(changed?.payload).toMatchObject({ status: 'Occurred' })
    const appointmentRequests = api.requests.filter((request) =>
      request.body?.includes('AeraHealthieAppointments'),
    )
    const lastVariables = JSON.parse(appointmentRequests.at(-1)?.body ?? '{}') as {
      variables?: Record<string, unknown>
    }
    expect(lastVariables.variables).not.toHaveProperty('startDate')
    expect(lastVariables.variables).not.toHaveProperty('endDate')
  })

  it('honors provider soft-deletion signals without claiming hard-delete completeness', async () => {
    const api = new FakeHealthie()
    api.add('providers')
    const type = api.add('appointment_types', { id: 'type-deleted' })
    api.update(type, { deleted_at: '2026-10-31T10:00:00.000Z' })
    api.add('locations')
    const appointment = api.add('appointments', { id: 'appointment-deleted', user_id: undefined })
    api.update(appointment, { deleted_at: '2026-10-31T10:30:00.000Z' })
    const connector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 10 },
      transport: api.transport,
    })
    const initial = await connector.startInitialSync(context())
    const result = await drain(connector, context(), initial.cursor)
    expect(
      result.events.find(
        (event) => event.providerEntityType === 'appointment_type' && event.providerEntityId === 'type-deleted',
      )?.eventType,
    ).toBe('deleted')
    expect(
      result.events.find(
        (event) => event.providerEntityType === 'appointment' && event.providerEntityId === 'appointment-deleted',
      )?.eventType,
    ).toBe('deleted')
    expect(connector.capabilities.webhooks).toBe(false)
  })

  it('maps auth, rate-limit and transient failures conservatively', async () => {
    const api = new FakeHealthie()
    api.add('providers')
    const connector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 10 },
      transport: api.transport,
    })
    expect(await connector.testConnection(context('invalid-key'))).toMatchObject({
      ok: false,
      code: 'AUTH_INVALID',
    })
    expect(await connector.testConnection(context('expired-key'))).toMatchObject({
      ok: false,
      code: 'AUTH_EXPIRED',
    })
    expect(await connector.testConnection(context('revoked-key'))).toMatchObject({
      ok: false,
      code: 'AUTH_REVOKED',
    })
    api.injectRateLimit()
    expect(await connector.testConnection(context())).toMatchObject({ ok: false, code: 'RATE_LIMITED' })
    api.injectTransientFailure()
    expect(await connector.testConnection(context())).toMatchObject({
      ok: false,
      code: 'PROVIDER_UNAVAILABLE',
    })
  })

  it('normalizes appointments into booking relations without clinical inference', async () => {
    const connector = createHealthieConnector({
      config: { environment: 'sandbox', pageSize: 10 },
      transport: new FakeHealthie().transport,
    })
    const raw: RawConnectorEvent = {
      providerEntityType: 'appointment',
      providerEntityId: 'appointment-normalize',
      eventType: 'updated',
      occurredAt: '2026-10-31T11:00:00.000Z',
      providerVersion: '2026-10-31T11:00:00.000Z',
      payload: {
        id: 'appointment-normalize',
        patient_id: 'patient-1',
        provider_id: 'provider-1',
        appointment_type_id: 'type-1',
        location_id: 'location-1',
        status: 'Provider-Specific-State',
      },
    }
    const envelope = createRawEnvelope({
      id: 'raw-healthie-normalize',
      workspaceId: 'ws-healthie-test',
      connectionId: 'conn-healthie-test',
      providerKey: 'healthie',
      providerVersion: '1.0.0',
      connectorVersion: '1.0.0',
      mappingVersion: null,
      event: raw,
      receivedAt: NOW.toISOString(),
    })
    const [normalized] = await connector.normalize({ envelope, payload: raw.payload })
    expect(normalized).toMatchObject({
      canonicalType: 'booking',
      nativeStatus: 'Provider-Specific-State',
      relations: {
        customer: { providerEntityType: 'patient_ref', providerEntityId: 'patient-1' },
        staff: { providerEntityType: 'organization_member', providerEntityId: 'provider-1' },
        product: { providerEntityType: 'appointment_type', providerEntityId: 'type-1' },
        location: { providerEntityType: 'appointment_location', providerEntityId: 'location-1' },
      },
    })
  })
})
