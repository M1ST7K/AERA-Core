import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  STOMX_INTEGRATION_MODE,
  STOMX_SCAFFOLD_CAPABILITIES,
  createStomxScaffoldConnector,
  toStomxRawEvent,
} from './stomx-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-stomx',
  connectionId: 'conn-stomx',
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
    providerKey: 'stomx',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('StomX partner-mediated fail-closed scaffold', () => {
  it('records partner-mediated integration status and no network capabilities', () => {
    expect(STOMX_INTEGRATION_MODE).toBe('partner-mediated')
    expect(STOMX_SCAFFOLD_CAPABILITIES).toMatchObject({
      patients: true,
      practitioners: true,
      locations: true,
      services: true,
      appointments: true,
      schedules: true,
      payments: true,
      verifiedRevenue: false,
      polling: false,
      historicalSync: false,
      incrementalSync: false,
      webhooks: false,
    })
  })

  it('fails closed instead of inventing a StomX API token or endpoint', async () => {
    const connector = createStomxScaffoldConnector()
    expect(connector.authStrategy).toEqual({ kind: 'none' })
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops contact, dental and clinical data at the projection boundary', () => {
    const event = toStomxRawEvent({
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
      prescription: 'private prescription',
      labResult: 'private lab',
      document: 'private document',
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
      /Sensitive Name|79999999999|patient@example|diagnosis|odontogram|private plan|private note|private image|private prescription|private lab|private document/i,
    )
  })

  it('normalizes appointment relations and keeps schedule slots as raw evidence', async () => {
    const connector = createStomxScaffoldConnector()
    const appointment = toStomxRawEvent({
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

    const slot = toStomxRawEvent({
      type: 'schedule_slot',
      id: 'slot-1',
      updatedAt: '2026-10-31T09:00:00Z',
      startsAt: '2026-11-01T10:00:00Z',
      practitionerId: 'doctor-1',
    })
    await expect(connector.normalize({ envelope: envelope(slot), payload: slot.payload })).resolves.toEqual([])
  })

  it('keeps payment evidence unverified', async () => {
    const connector = createStomxScaffoldConnector()
    const payment = toStomxRawEvent({
      type: 'payment',
      id: 'payment-1',
      updatedAt: '2026-10-31T11:00:00Z',
      patientId: 'patient-1',
      amountMinor: 42_000,
      currency: 'RUB',
    })
    const [normalized] = await connector.normalize({
      envelope: envelope(payment),
      payload: payment.payload,
    })
    expect(normalized).toMatchObject({
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 42_000, currency: 'RUB' },
        confirmed: false,
      },
    })
  })
})
