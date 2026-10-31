import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  KLIENTIKS_SCAFFOLD_CAPABILITIES,
  createKlientiksScaffoldConnector,
  toKlientiksRawEvent,
} from './klientiks-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-klientiks',
  connectionId: 'conn-klientiks',
  credentials: { accountId: 'acc-1', userId: 'user-1', token: 'secret' },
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
    providerKey: 'klientiks',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('Klientiks open-API boundary scaffold', () => {
  it('reserves account/user/token credentials server-side and fails closed on wire behavior', async () => {
    const connector = createKlientiksScaffoldConnector()
    expect(connector.authStrategy).toEqual({
      kind: 'static_token',
      fields: ['accountId', 'userId', 'token'],
    })
    expect(KLIENTIKS_SCAFFOLD_CAPABILITIES.verifiedRevenue).toBe(false)
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops contact PII, medical documents, clinical notes, labs and message content', () => {
    const event = toKlientiksRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'planned',
      patientId: 'patient-1',
      practitionerId: 'staff-1',
      serviceId: 'service-1',
      locationId: 'location-1',
      patientName: 'Sensitive Name',
      phone: '+79999999999',
      email: 'patient@example.test',
      diagnosis: 'private diagnosis',
      clinicalNote: 'private note',
      treatmentPlan: 'private plan',
      labResult: 'private lab',
      document: 'private document',
      chatMessage: 'private message',
    } as never)

    expect(event.payload).toEqual({
      source_event_id: 'appointment-1',
      status: 'planned',
      patient_id: 'patient-1',
      practitioner_id: 'staff-1',
      location_id: 'location-1',
      service_id: 'service-1',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|clinical|private plan|private lab|private document|private message/i,
    )
  })

  it('normalizes operational relations without guessing appointment state', async () => {
    const connector = createKlientiksScaffoldConnector()
    const appointment = toKlientiksRawEvent({
      type: 'appointment',
      id: 'appointment-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-specific-confirmed',
      patientId: 'patient-1',
      practitionerId: 'staff-1',
      serviceId: 'service-1',
      locationId: 'location-1',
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
        staff: { providerEntityType: 'practitioner', providerEntityId: 'staff-1' },
        location: { providerEntityType: 'location', providerEntityId: 'location-1' },
        product: { providerEntityType: 'service', providerEntityId: 'service-1' },
      },
    })
  })

  it('keeps finance unverified while preserving explicit amount and currency', async () => {
    const connector = createKlientiksScaffoldConnector()
    const payment = toKlientiksRawEvent({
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
