import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  IDENT_SCAFFOLD_CAPABILITIES,
  createIdentScaffoldConnector,
  toIdentRawEvent,
} from './ident-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-ident',
  connectionId: 'conn-ident',
  credentials: {},
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

function envelope(event: RawConnectorEvent) {
  return createRawEnvelope({
    id: `raw-${event.providerEntityType}-${event.providerEntityId}`,
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: 'ident',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('IDENT fail-closed dental PMS scaffold', () => {
  it('declares operational projections but no network or verified revenue capability', () => {
    expect(IDENT_SCAFFOLD_CAPABILITIES).toMatchObject({
      patients: true,
      practitioners: true,
      locations: true,
      services: true,
      appointments: true,
      payments: true,
      verifiedRevenue: false,
      polling: false,
      historicalSync: false,
      incrementalSync: false,
      webhooks: false,
      writeBack: { createTask: false, updateEntity: false, createSegment: false },
    })
  })

  it('fails closed instead of assuming database, gateway or auth behavior', async () => {
    const connector = createIdentScaffoldConnector()
    expect(connector.authStrategy).toEqual({ kind: 'none' })
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.startInitialSync(ctx)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops patient PII, dental chart and clinical fields at the projection boundary', () => {
    const event = toIdentRawEvent({
      type: 'appointment',
      id: 'visit-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'planned',
      patientId: 'patient-1',
      practitionerId: 'doctor-1',
      locationId: 'branch-1',
      serviceId: 'service-1',
      patientName: 'Sensitive Name',
      phone: '+79999999999',
      email: 'patient@example.test',
      diagnosis: 'private diagnosis',
      dentalFormula: 'private odontogram',
      treatmentPlan: 'private plan',
      clinicalNote: 'private note',
      xray: 'private image',
      document: 'private document',
      labResult: 'private lab',
    } as never)

    expect(event.payload).toEqual({
      source_event_id: 'visit-1',
      status: 'planned',
      patient_id: 'patient-1',
      practitioner_id: 'doctor-1',
      location_id: 'branch-1',
      service_id: 'service-1',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|odontogram|private plan|private note|private image|private document|private lab/i,
    )
  })

  it('normalizes appointments with pseudonymous patient and operational relations', async () => {
    const connector = createIdentScaffoldConnector()
    const appointment = toIdentRawEvent({
      type: 'appointment',
      id: 'visit-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-state',
      patientId: 'patient-1',
      practitionerId: 'doctor-1',
      locationId: 'branch-1',
      serviceId: 'service-1',
    })
    const [booking] = await connector.normalize({
      envelope: envelope(appointment),
      payload: appointment.payload,
    })
    expect(booking).toMatchObject({
      canonicalType: 'booking',
      nativeStatus: 'provider-state',
      relations: {
        customer: { providerEntityType: 'patient', providerEntityId: 'patient-1' },
        staff: { providerEntityType: 'practitioner', providerEntityId: 'doctor-1' },
        location: { providerEntityType: 'location', providerEntityId: 'branch-1' },
        product: { providerEntityType: 'service', providerEntityId: 'service-1' },
      },
    })
  })

  it('keeps projected payment money unverified', async () => {
    const connector = createIdentScaffoldConnector()
    const payment = toIdentRawEvent({
      type: 'payment',
      id: 'payment-1',
      updatedAt: '2026-10-31T11:00:00Z',
      patientId: 'patient-1',
      amountMinor: 25_000,
      currency: 'RUB',
    })
    const [normalized] = await connector.normalize({
      envelope: envelope(payment),
      payload: payment.payload,
    })
    expect(normalized).toMatchObject({
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 25_000, currency: 'RUB' },
        confirmed: false,
      },
    })
  })
})
