import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  SQNS_PUBLIC_SWAGGER_DOCS,
  SQNS_SCAFFOLD_CAPABILITIES,
  createSqnsScaffoldConnector,
  toSqnsRawEvent,
} from './sqns-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-sqns',
  connectionId: 'conn-sqns',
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
    providerKey: 'sqns',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('SQNS fail-closed healthcare scaffold', () => {
  it('records only the official public Swagger documentation locations, not invented API roots', () => {
    expect(SQNS_PUBLIC_SWAGGER_DOCS).toEqual([
      'https://crm3.sqns.ru/docs/swagger/',
      'https://crm2.sqns.ru/docs/swagger/',
    ])
  })

  it('declares no finance or network capability before the official Swagger contract is readable', () => {
    expect(SQNS_SCAFFOLD_CAPABILITIES).toMatchObject({
      patients: true,
      customers: true,
      appointments: true,
      bookings: true,
      schedules: true,
      payments: false,
      invoices: false,
      verifiedRevenue: false,
      polling: false,
      historicalSync: false,
      incrementalSync: false,
      webhooks: false,
      writeBack: { createTask: false, updateEntity: false, createSegment: false },
    })
  })

  it('fails closed instead of inventing auth or endpoint behavior', async () => {
    const connector = createSqnsScaffoldConnector()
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

  it('drops patient PII, dental and clinical fields at the projection boundary', () => {
    const event = toSqnsRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'confirmed',
      patientId: 'patient-42',
      patientName: 'Sensitive Name',
      phone: '+79999999999',
      email: 'patient@example.test',
      diagnosis: 'private diagnosis',
      clinicalNote: 'private note',
      dentalFormula: 'private odontogram',
      treatmentPlan: 'private plan',
      labResult: 'private lab',
    } as never)

    expect(event.payload).toEqual({
      source_event_id: 'appointment-1',
      status: 'confirmed',
      patient_id: 'patient-42',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|clinical|odontogram|private plan|private lab/i,
    )
  })

  it('normalizes explicit patient refs pseudonymously and preserves appointment native status', async () => {
    const connector = createSqnsScaffoldConnector()
    const patient = toSqnsRawEvent({
      type: 'patient_ref',
      id: 'patient-42',
      updatedAt: '2026-10-31T09:00:00Z',
    })
    const [customer] = await connector.normalize({ envelope: envelope(patient), payload: patient.payload })
    expect(customer).toMatchObject({
      canonicalType: 'customer',
      attributes: { displayLabel: 'SQNS Patient #patient-42' },
    })

    const appointment = toSqnsRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-specific-confirmed',
      patientId: 'patient-42',
    })
    const [booking] = await connector.normalize({
      envelope: envelope(appointment),
      payload: appointment.payload,
    })
    expect(booking).toMatchObject({
      canonicalType: 'booking',
      nativeStatus: 'provider-specific-confirmed',
      relations: {
        customer: { providerEntityType: 'patient', providerEntityId: 'patient-42' },
      },
    })
  })

  it('keeps schedule slots as raw evidence until the official schema is verified', async () => {
    const connector = createSqnsScaffoldConnector()
    const slot = toSqnsRawEvent({
      type: 'schedule_slot',
      id: 'slot-1',
      updatedAt: '2026-10-31T08:00:00Z',
      startsAt: '2026-11-01T10:00:00Z',
    })
    const normalized = await connector.normalize({ envelope: envelope(slot), payload: slot.payload })
    expect(normalized).toEqual([])
  })
})
