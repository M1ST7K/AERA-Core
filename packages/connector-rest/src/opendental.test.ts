import {
  createRawEnvelope,
  type ConnectorContext,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { FakeOpenDental } from './opendental.fake'
import {
  OPENDENTAL_API_ORIGIN,
  OPENDENTAL_CAPABILITIES,
  createOpenDentalConnector,
  openDentalLocalMinusOneSecond,
  openDentalLocalTimestamp,
  parseOpenDentalConfig,
  projectOpenDentalRecord,
} from './opendental'

const context = (
  developerKey = 'valid-developer',
  customerKey = 'valid-customer',
): ConnectorContext => ({
  workspaceId: 'ws-opendental',
  connectionId: 'conn-opendental',
  credentials: { developerKey, customerKey },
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
    providerKey: 'opendental',
    providerVersion: '1.0.0',
    connectorVersion: '1.0.0',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

async function drain(
  connector: ReturnType<typeof createOpenDentalConnector>,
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

describe('Open Dental production connector', () => {
  it('validates page size and provider-local timestamp helpers without UTC inference', () => {
    expect(parseOpenDentalConfig({})).toEqual({ ok: true, value: { pageSize: 100 } })
    expect(parseOpenDentalConfig({ pageSize: 1 }).ok).toBe(true)
    expect(parseOpenDentalConfig({ pageSize: 101 }).ok).toBe(false)
    expect(openDentalLocalTimestamp('2026-10-31 12:34:56')).toBe('2026-10-31 12:34:56')
    expect(openDentalLocalTimestamp('2026-02-31 12:34:56')).toBeUndefined()
    expect(openDentalLocalMinusOneSecond('2026-11-01 00:00:00')).toBe('2026-10-31 23:59:59')
  })

  it('uses the fixed Remote API host and exact ODFHIR dual-key authorization', async () => {
    const api = new FakeOpenDental()
    api.add('providers')
    const connector = createOpenDentalConnector({
      config: { pageSize: 100 },
      transport: api.transport,
    })
    await expect(connector.testConnection(context())).resolves.toMatchObject({ ok: true })
    const request = api.requests[0]
    expect(request?.url.origin).toBe(OPENDENTAL_API_ORIGIN)
    expect(request?.url.pathname).toBe('/api/v1/providers')
    expect(request?.headers).toMatchObject({
      Authorization: 'ODFHIR valid-developer/valid-customer',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    })
    expect(connector.authStrategy).toEqual({
      kind: 'static_token',
      fields: ['developerKey', 'customerKey'],
    })
  })

  it('declares operational analytics only and no money/webhook capability', () => {
    expect(OPENDENTAL_CAPABILITIES).toMatchObject({
      patients: true,
      practitioners: true,
      locations: true,
      services: true,
      appointments: true,
      payments: false,
      invoices: false,
      verifiedRevenue: false,
      polling: true,
      historicalSync: true,
      incrementalSync: true,
      webhooks: false,
    })
  })

  it('allowlists appointment fields before raw ingestion and derives only pseudonymous patient refs', () => {
    const events = projectOpenDentalRecord(
      'appointments',
      {
        AptNum: 10,
        PatNum: 20,
        AptStatus: 'Scheduled',
        ProvNum: 30,
        ClinicNum: 40,
        AppointmentTypeNum: 50,
        AptDateTime: '2026-11-02 09:30:00',
        DateTStamp: '2026-10-31 12:00:00',
        Note: 'private appointment note',
        ProcDescript: 'clinical procedure detail',
        confirmed: 'private confirmation text',
        InsPlan1: 999,
        patient_name: 'Sensitive Patient',
        WirelessPhone: '5551234567',
      },
      context(),
    )
    expect(events).toHaveLength(2)
    const patient = events.find((event) => event.providerEntityType === 'patient_ref')
    const booking = events.find((event) => event.providerEntityType === 'appointment')
    expect(patient?.payload).toEqual({ id: '20' })
    expect(booking?.payload).toEqual({
      id: '10',
      updated_at_local: '2026-10-31 12:00:00',
      status: 'Scheduled',
      patient_id: '20',
      provider_id: '30',
      clinic_id: '40',
      appointment_type_id: '50',
      starts_at_local: '2026-11-02 09:30:00',
    })
    expect(JSON.stringify(booking?.payload)).not.toMatch(
      /private|clinical|confirmed|InsPlan|patient_name|WirelessPhone|ProcDescript|Note/i,
    )
  })

  it('drops provider SSN/license/birthdate and clinic address/contact data', () => {
    const provider = projectOpenDentalRecord(
      'providers',
      {
        ProvNum: 7,
        Abbr: 'DOC7',
        ProvStatus: 'Active',
        DateTStamp: '2026-10-31 10:00:00',
        FName: 'Sensitive',
        LName: 'Doctor',
        SSN: '123456789',
        StateLicense: 'SECRET',
        Birthdate: '1980-01-01',
      },
      context(),
    )[0]
    const clinic = projectOpenDentalRecord(
      'clinics',
      {
        ClinicNum: 8,
        Description: 'Downtown',
        Address: '123 Main',
        Phone: '5550000000',
        BillingAddress: 'Private',
      },
      context(),
    )[0]
    expect(provider?.payload).toEqual({
      id: '7',
      label: 'DOC7',
      status: 'Active',
      updated_at_local: '2026-10-31 10:00:00',
    })
    expect(clinic?.payload).toEqual({ id: '8', label: 'Downtown' })
  })

  it('runs Offset pagination, initial history scan, then DateTStamp delta without forbidden endpoints', async () => {
    const api = new FakeOpenDental()
    const provider = api.add('providers', { ProvNum: 1, Abbr: 'DOC1' })
    api.add('providers', { ProvNum: 2, Abbr: 'DOC2' })
    api.add('providers', { ProvNum: 3, Abbr: 'DOC3' })
    api.add('clinics', { ClinicNum: 1, Description: 'Main' })
    api.add('appointmenttypes', { AppointmentTypeNum: 1, AppointmentTypeName: 'Consultation' })
    const appointment = api.add('appointments', {
      AptNum: 100,
      PatNum: 200,
      ProvNum: 1,
      ClinicNum: 1,
      AppointmentTypeNum: 1,
      AptDateTime: '2026-11-05 10:00:00',
      AptStatus: 'Scheduled',
    })
    api.add('appointments', {
      AptNum: 101,
      PatNum: 201,
      ProvNum: 2,
      ClinicNum: 1,
      AppointmentTypeNum: 1,
      AptDateTime: '2026-11-06 10:00:00',
      AptStatus: 'Scheduled',
    })
    api.add('appointments', {
      AptNum: 102,
      PatNum: 202,
      ProvNum: 3,
      ClinicNum: 1,
      AppointmentTypeNum: 1,
      AptDateTime: '2026-11-07 10:00:00',
      AptStatus: 'Scheduled',
    })

    const connector = createOpenDentalConnector({
      config: { pageSize: 2 },
      transport: api.transport,
    })
    const first = await drain(connector, context(), null)
    expect(first.events.some((event) => event.providerEntityType === 'appointment')).toBe(true)
    expect(
      api.requests.some((request) =>
        /patients|procedurelogs|payments|documents|allerg|medication|treatment/i.test(
          request.url.pathname,
        ),
      ),
    ).toBe(false)
    expect(api.requests.some((request) => request.url.searchParams.get('Offset') === '2')).toBe(true)
    const initialAppointmentRequest = api.requests.find(
      (request) => request.url.pathname === '/api/v1/appointments',
    )
    expect(initialAppointmentRequest?.url.searchParams.get('dateStart')).toBe('2025-01-01')
    expect(initialAppointmentRequest?.url.searchParams.has('DateTStamp')).toBe(false)

    api.requests.length = 0
    api.update(appointment, { AptStatus: 'Complete' })
    api.update(provider, { ProvStatus: 'Inactive' })
    const second = await drain(connector, context(), first.cursor)
    expect(second.events.some((event) => event.providerEntityId === '100')).toBe(true)
    expect(second.events.some((event) => event.providerEntityId === '1')).toBe(true)
    expect(api.requests.some((request) => request.url.searchParams.has('DateTStamp'))).toBe(true)
    expect(api.requests.some((request) => request.url.pathname === '/api/v1/clinics')).toBe(false)
    expect(api.requests.some((request) => request.url.pathname === '/api/v1/appointmenttypes')).toBe(
      false,
    )
  })

  it('normalizes appointment relations without retaining patient identity fields', async () => {
    const connector = createOpenDentalConnector({
      config: { pageSize: 100 },
      transport: new FakeOpenDental().transport,
    })
    const events = projectOpenDentalRecord(
      'appointments',
      {
        AptNum: 77,
        PatNum: 88,
        ProvNum: 99,
        ClinicNum: 11,
        AppointmentTypeNum: 12,
        AptStatus: 'Broken',
        AptDateTime: '2026-11-03 14:00:00',
        DateTStamp: '2026-10-31 14:00:00',
      },
      context(),
    )
    const patient = events.find((event) => event.providerEntityType === 'patient_ref')!
    const booking = events.find((event) => event.providerEntityType === 'appointment')!
    const customerEnvelope = (await connector.normalize({
      envelope: envelope(patient),
      payload: patient.payload,
    }))[0]
    const bookingEnvelope = (await connector.normalize({
      envelope: envelope(booking),
      payload: booking.payload,
    }))[0]
    expect(customerEnvelope).toMatchObject({
      canonicalType: 'customer',
      attributes: { displayLabel: 'Open Dental Patient #88' },
    })
    expect(bookingEnvelope).toMatchObject({
      canonicalType: 'booking',
      nativeStatus: 'Broken',
      relations: {
        customer: { providerEntityType: 'patient_ref', providerEntityId: '88' },
        staff: { providerEntityType: 'provider', providerEntityId: '99' },
        location: { providerEntityType: 'clinic', providerEntityId: '11' },
        product: { providerEntityType: 'appointment_type', providerEntityId: '12' },
      },
    })
  })

  it('maps 429 Retry-After and missing credentials safely', async () => {
    const api = new FakeOpenDental()
    const connector = createOpenDentalConnector({
      config: { pageSize: 100 },
      transport: api.transport,
    })
    api.injectRateLimit()
    const error = await connector.runIncrementalSync(context(), null).then(
      () => undefined,
      (value: unknown) => value,
    )
    expect(error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterSeconds: 7 })
    await expect(connector.testConnection(context('', ''))).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_INVALID',
    })
  })
})
