import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  ISTOM_PUBLIC_API_STATUS,
  ISTOM_SCAFFOLD_CAPABILITIES,
  createIstomScaffoldConnector,
  parseIstomConfig,
  toIstomRawEvent,
} from './istom-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-istom',
  connectionId: 'conn-istom',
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
    providerKey: 'istom',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('iStom Cloud-aware fail-closed scaffold', () => {
  it('separates cloud and local deployment status without inventing a wire contract', () => {
    expect(parseIstomConfig({ deployment: 'cloud' })).toEqual({
      ok: true,
      value: { deployment: 'cloud' },
    })
    expect(parseIstomConfig({ deployment: 'local' })).toEqual({
      ok: true,
      value: { deployment: 'local' },
    })
    expect(parseIstomConfig({ deployment: 'unknown' }).ok).toBe(false)
    expect(ISTOM_PUBLIC_API_STATUS).toEqual({
      cloud: 'vendor-claims-api-no-public-contract',
      local: 'no-public-third-party-api-contract',
    })
  })

  it('declares operational projections but no network or verified revenue capability', () => {
    expect(ISTOM_SCAFFOLD_CAPABILITIES).toMatchObject({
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
    })
  })

  it('fails closed for both cloud and local deployments', async () => {
    for (const deployment of ['cloud', 'local'] as const) {
      const connector = createIstomScaffoldConnector({ deployment })
      expect(connector.authStrategy).toEqual({ kind: 'none' })
      await expect(connector.testConnection(ctx)).resolves.toMatchObject({
        ok: false,
        code: 'VALIDATION_FAILED',
      })
      await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      })
    }
  })

  it('drops patient contact, dental and clinical fields', () => {
    const event = toIstomRawEvent({
      type: 'appointment',
      id: 'visit-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'planned',
      patientId: 'patient-1',
      practitionerId: 'doctor-1',
      locationId: 'clinic-1',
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
      location_id: 'clinic-1',
      service_id: 'service-1',
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|odontogram|private plan|private note|private image|private prescription|private lab|private document/i,
    )
  })

  it('normalizes appointment relations and keeps payment unverified', async () => {
    const connector = createIstomScaffoldConnector({ deployment: 'cloud' })
    const appointment = toIstomRawEvent({
      type: 'appointment',
      id: 'visit-1',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-state',
      patientId: 'patient-1',
      practitionerId: 'doctor-1',
      locationId: 'clinic-1',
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
        location: { providerEntityType: 'location', providerEntityId: 'clinic-1' },
        product: { providerEntityType: 'service', providerEntityId: 'service-1' },
      },
    })

    const payment = toIstomRawEvent({
      type: 'payment',
      id: 'payment-1',
      updatedAt: '2026-10-31T11:00:00Z',
      patientId: 'patient-1',
      amountMinor: 19_900,
      currency: 'RUB',
    })
    const [normalized] = await connector.normalize({
      envelope: envelope(payment),
      payload: payment.payload,
    })
    expect(normalized).toMatchObject({
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 19_900, currency: 'RUB' },
        confirmed: false,
      },
    })
  })
})
