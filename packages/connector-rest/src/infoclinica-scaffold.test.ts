import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  INFOCLINICA_SCAFFOLD_CAPABILITIES,
  createInfoclinicaScaffoldConnector,
  parseInfoclinicaConfig,
  toInfoclinicaRawEvent,
} from './infoclinica-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-infoclinica',
  connectionId: 'conn-infoclinica',
  credentials: { secretKey: 'secret' },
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
    providerKey: 'infoclinica',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('Infoclinica portal API scaffold', () => {
  it('accepts only root HTTPS clinic portal origins', () => {
    expect(parseInfoclinicaConfig({ portalUrl: 'https://demo.infoclinica.ru' }).ok).toBe(true)
    for (const portalUrl of [
      'http://demo.infoclinica.ru',
      'https://user:pass@demo.infoclinica.ru',
      'https://demo.infoclinica.ru/api',
      'https://demo.infoclinica.ru?key=secret',
    ]) expect(parseInfoclinicaConfig({ portalUrl }).ok).toBe(false)
  })

  it('reserves the documented portal secret server-side but fails closed on network behavior', async () => {
    const connector = createInfoclinicaScaffoldConnector({ portalUrl: 'https://demo.infoclinica.ru' })
    expect(connector.authStrategy).toEqual({ kind: 'static_token', fields: ['secretKey'] })
    expect(INFOCLINICA_SCAFFOLD_CAPABILITIES.verifiedRevenue).toBe(false)
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops contact, EHR, dental, laboratory and document fields', () => {
    const event = toInfoclinicaRawEvent({
      type: 'appointment',
      id: 'visit-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'planned',
      patientId: 'patient-1',
      practitionerId: 'doctor-1',
      locationId: 'room-1',
      patientName: 'Sensitive Name',
      phone: '+79999999999',
      email: 'patient@example.test',
      diagnosis: 'private diagnosis',
      clinicalNote: 'private note',
      ehr: 'private history',
      protocol: 'private protocol',
      document: 'private doc',
      labResult: 'private lab',
      dentalFormula: 'private dental',
    } as never)
    expect(event.payload).toEqual({
      source_event_id: 'visit-1',
      status: 'planned',
      patient_id: 'patient-1',
      practitioner_id: 'doctor-1',
      location_id: 'room-1',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|clinical|history|protocol|private doc|private lab|private dental/i,
    )
  })

  it('normalizes appointments and unverified payments without clinical truth', async () => {
    const connector = createInfoclinicaScaffoldConnector({ portalUrl: 'https://demo.infoclinica.ru' })
    const appointment = toInfoclinicaRawEvent({
      type: 'appointment',
      id: 'visit-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-state',
      patientId: 'patient-1',
      practitionerId: 'doctor-1',
      locationId: 'room-1',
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
        location: { providerEntityType: 'location', providerEntityId: 'room-1' },
      },
    })

    const payment = toInfoclinicaRawEvent({
      type: 'payment',
      id: 'payment-1',
      updatedAt: '2026-10-31T11:00:00Z',
      patientId: 'patient-1',
      amountMinor: 10_000,
      currency: 'RUB',
    })
    const [normalized] = await connector.normalize({ envelope: envelope(payment), payload: payment.payload })
    expect(normalized).toMatchObject({
      canonicalType: 'payment',
      attributes: { amount: { amountMinor: 10_000, currency: 'RUB' }, confirmed: false },
    })
  })
})
