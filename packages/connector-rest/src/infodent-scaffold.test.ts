import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  INFODENT_SCAFFOLD_CAPABILITIES,
  createInfodentScaffoldConnector,
  parseInfodentConfig,
  toInfodentRawEvent,
} from './infodent-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-infodent',
  connectionId: 'conn-infodent',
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
    providerKey: 'infodent',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('Infodent portal API scaffold', () => {
  it('accepts only root HTTPS clinic portal origins', () => {
    expect(parseInfodentConfig({ portalUrl: 'https://demo.infoclinica.ru' }).ok).toBe(true)
    for (const portalUrl of [
      'http://demo.infoclinica.ru',
      'https://user:pass@demo.infoclinica.ru',
      'https://demo.infoclinica.ru/api',
      'https://demo.infoclinica.ru?key=secret',
      'https://demo.infoclinica.ru/#secret',
    ]) expect(parseInfodentConfig({ portalUrl }).ok).toBe(false)
  })

  it('reserves the documented portal secret but fails closed on wire behavior', async () => {
    const connector = createInfodentScaffoldConnector({ portalUrl: 'https://demo.infoclinica.ru' })
    expect(connector.authStrategy).toEqual({ kind: 'static_token', fields: ['secretKey'] })
    expect(INFODENT_SCAFFOLD_CAPABILITIES.verifiedRevenue).toBe(false)
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops contact, dental and clinical data at the projection boundary', () => {
    const event = toInfodentRawEvent({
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
      analysis: 'private analysis',
      xray: 'private image',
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
      /Sensitive Name|79999999999|patient@example|diagnosis|odontogram|private plan|private note|private analysis|private image|private document/i,
    )
  })

  it('normalizes operational relations while keeping provider-native appointment status', async () => {
    const connector = createInfodentScaffoldConnector({ portalUrl: 'https://demo.infoclinica.ru' })
    const appointment = toInfodentRawEvent({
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

  it('keeps payment evidence unverified', async () => {
    const connector = createInfodentScaffoldConnector({ portalUrl: 'https://demo.infoclinica.ru' })
    const payment = toInfodentRawEvent({
      type: 'payment',
      id: 'payment-1',
      updatedAt: '2026-10-31T11:00:00Z',
      patientId: 'patient-1',
      amountMinor: 34_500,
      currency: 'RUB',
    })
    const [normalized] = await connector.normalize({
      envelope: envelope(payment),
      payload: payment.payload,
    })
    expect(normalized).toMatchObject({
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 34_500, currency: 'RUB' },
        confirmed: false,
      },
    })
  })
})
