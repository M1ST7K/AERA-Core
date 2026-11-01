import {
  createRawEnvelope,
  type ConnectorContext,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  PABAU_SCAFFOLD_CAPABILITIES,
  createPabauScaffoldConnector,
  toPabauRawEvent,
} from './pabau-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-pabau',
  connectionId: 'conn-pabau',
  credentials: { apiKey: 'secret' },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-11-01T01:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

function envelope(event: RawConnectorEvent) {
  return createRawEnvelope({
    id: `raw-${event.providerEntityType}-${event.providerEntityId}`,
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: 'pabau',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('Pabau fail-closed healthcare scaffold', () => {
  it('declares operational capabilities without finance or network sync claims', () => {
    expect(PABAU_SCAFFOLD_CAPABILITIES).toMatchObject({
      patients: true,
      practitioners: true,
      locations: true,
      services: true,
      appointments: true,
      payments: false,
      verifiedRevenue: false,
      polling: false,
      historicalSync: false,
      incrementalSync: false,
      webhooks: false,
      writeBack: {
        createTask: false,
        updateEntity: false,
        createSegment: false,
      },
    })
  })

  it('reserves a server-side API key but fails closed without the current production wire contract', async () => {
    const connector = createPabauScaffoldConnector()
    expect(connector.authStrategy).toEqual({
      kind: 'static_token',
      fields: ['apiKey'],
    })
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.startInitialSync(ctx)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
    await expect(
      connector.runIncrementalSync(ctx, 'cursor'),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops patient contact data, appointment free text and clinical payloads at the projection boundary', () => {
    const event = toPabauRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'confirmed',
      patientId: 'patient-1',
      practitionerId: 'practitioner-1',
      serviceId: 'service-1',
      locationId: 'location-1',
      patientName: 'Sensitive Name',
      phone: '+441234567890',
      email: 'patient@example.test',
      address: 'private address',
      dateOfBirth: '1990-01-01',
      appointmentNote: 'private appointment note',
      reason: 'private reason',
      medicalForm: 'private form',
      treatmentNote: 'private treatment note',
      prescription: 'private rx',
      labResult: 'private lab',
      document: 'private document',
    })

    expect(event.payload).toEqual({
      source_event_id: 'appointment-1',
      patient_id: 'patient-1',
      practitioner_id: 'practitioner-1',
      location_id: 'location-1',
      service_id: 'service-1',
      status: 'confirmed',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|441234567890|patient@example|private address|1990-01-01|appointment note|private reason|private form|treatment note|private rx|private lab|private document/i,
    )
  })

  it('normalizes pseudonymous patient, staff, location, service and appointment relations', async () => {
    const connector = createPabauScaffoldConnector()
    const patient = toPabauRawEvent({
      type: 'patient_ref',
      id: 'patient-1',
      updatedAt: '2026-10-31T08:00:00Z',
    })
    const [customer] = await connector.normalize({
      envelope: envelope(patient),
      payload: patient.payload,
    })
    expect(customer).toMatchObject({
      canonicalType: 'customer',
      attributes: { displayLabel: 'Pabau Patient #patient-1' },
    })

    const appointment = toPabauRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-native-status',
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
      nativeStatus: 'provider-native-status',
      relations: {
        customer: {
          providerEntityType: 'patient',
          providerEntityId: 'patient-1',
        },
        staff: {
          providerEntityType: 'practitioner',
          providerEntityId: 'practitioner-1',
        },
        location: {
          providerEntityType: 'location',
          providerEntityId: 'location-1',
        },
        product: {
          providerEntityType: 'service',
          providerEntityId: 'service-1',
        },
      },
    })
  })
})
