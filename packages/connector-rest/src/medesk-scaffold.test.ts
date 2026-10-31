import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  MEDESK_SCAFFOLD_CAPABILITIES,
  createMedeskScaffoldConnector,
  toMedeskRawEvent,
} from './medesk-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-medesk',
  connectionId: 'conn-medesk',
  credentials: { apiUserId: 'user-1', apiToken: 'secret' },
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
    providerKey: 'medesk',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('Medesk fail-closed healthcare scaffold', () => {
  it('declares operational capabilities but no verified revenue or network sync', () => {
    expect(MEDESK_SCAFFOLD_CAPABILITIES).toMatchObject({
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

  it('reserves server-side API user id + token but fails closed without the official wire contract', async () => {
    const connector = createMedeskScaffoldConnector()
    expect(connector.authStrategy).toEqual({
      kind: 'static_token',
      fields: ['apiUserId', 'apiToken'],
    })
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.startInitialSync(ctx)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops patient contact data and all clinical/EHR fields at the projection boundary', () => {
    const event = toMedeskRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'confirmed',
      patientId: 'patient-1',
      practitionerId: 'practitioner-1',
      serviceId: 'service-1',
      locationId: 'location-1',
      patientName: 'Sensitive Name',
      phone: '+79999999999',
      email: 'patient@example.test',
      diagnosis: 'private diagnosis',
      clinicalNote: 'private note',
      prescription: 'private rx',
      labResult: 'private lab',
      questionnaire: 'private form',
      messageBody: 'private message',
      document: 'private document',
    } as never)

    expect(event.payload).toEqual({
      source_event_id: 'appointment-1',
      patient_id: 'patient-1',
      practitioner_id: 'practitioner-1',
      location_id: 'location-1',
      service_id: 'service-1',
      status: 'confirmed',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|clinical|private rx|private lab|private form|private message|private document/i,
    )
  })

  it('normalizes pseudonymous patient, staff, location, service and appointment relations', async () => {
    const connector = createMedeskScaffoldConnector()
    const patient = toMedeskRawEvent({
      type: 'patient_ref',
      id: 'patient-1',
      updatedAt: '2026-10-31T08:00:00Z',
    })
    const [customer] = await connector.normalize({ envelope: envelope(patient), payload: patient.payload })
    expect(customer).toMatchObject({
      canonicalType: 'customer',
      attributes: { displayLabel: 'Medesk Patient #patient-1' },
    })

    const appointment = toMedeskRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-specific-confirmed',
      patientId: 'patient-1',
      practitionerId: 'practitioner-1',
      locationId: 'location-1',
      serviceId: 'service-1',
    })
    const [booking] = await connector.normalize({
      envelope: envelope(appointment),
      payload: appointment.payload,
    })
    expect(booking).toMatchObject({
      canonicalType: 'booking',
      nativeStatus: 'provider-specific-confirmed',
      relations: {
        customer: { providerEntityType: 'patient', providerEntityId: 'patient-1' },
        staff: { providerEntityType: 'practitioner', providerEntityId: 'practitioner-1' },
        location: { providerEntityType: 'location', providerEntityId: 'location-1' },
        product: { providerEntityType: 'service', providerEntityId: 'service-1' },
      },
    })
  })

  it('keeps payment unverified while preserving explicit amount and currency', async () => {
    const connector = createMedeskScaffoldConnector()
    const payment = toMedeskRawEvent({
      type: 'payment',
      id: 'payment-1',
      updatedAt: '2026-10-31T11:00:00Z',
      patientId: 'patient-1',
      amountMinor: 48_500,
      currency: 'RUB',
    })
    expect(payment.payload).toMatchObject({
      amount_minor: 48_500,
      currency: 'RUB',
      confirmed: false,
    })
    const [normalized] = await connector.normalize({
      envelope: envelope(payment),
      payload: payment.payload,
    })
    expect(normalized).toMatchObject({
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 48_500, currency: 'RUB' },
        confirmed: false,
      },
    })
  })
})
