import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  MEDIALOG_INTEROP_MODES,
  MEDIALOG_PREFERRED_CONNECTOR,
  MEDIALOG_SCAFFOLD_CAPABILITIES,
  createMedialogFallbackScaffold,
  toMedialogRawEvent,
} from './medialog-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-medialog', connectionId: 'conn-medialog', credentials: {}, config: {},
  historyFrom: '2025-01-01T00:00:00.000Z', now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}
function envelope(event: RawConnectorEvent) {
  return createRawEnvelope({ id: `raw-${event.providerEntityType}-${event.providerEntityId}`, workspaceId: ctx.workspaceId, connectionId: ctx.connectionId, providerKey: 'medialog', providerVersion: '0.1.0-scaffold', connectorVersion: '0.1.0-scaffold', mappingVersion: null, event, receivedAt: ctx.now().toISOString() })
}

describe('Medialog FHIR-first scaffold', () => {
  it('prefers the existing FHIR R4 adapter and records official interoperability modes', () => {
    expect(MEDIALOG_PREFERRED_CONNECTOR).toBe('fhir-r4')
    expect(MEDIALOG_INTEROP_MODES).toEqual(['fhir-r4', 'rest', 'grpc', 'hl7-v2', 'ihe-xds'])
    expect(MEDIALOG_SCAFFOLD_CAPABILITIES.fhir).toBe(true)
  })

  it('keeps vendor-specific network integration fail-closed', async () => {
    const connector = createMedialogFallbackScaffold()
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({ ok: false, code: 'VALIDATION_FAILED' })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })

  it('drops clinical, lab, document and image data from fallback projections', () => {
    const event = toMedialogRawEvent({
      type: 'appointment', id: 'appointment-1', updatedAt: '2026-10-31T10:00:00Z', status: 'planned', patientId: 'patient-1', practitionerId: 'doctor-1',
      diagnosis: 'private diagnosis', clinicalNote: 'private note', labResult: 'private lab', medicalImage: 'private image', document: 'private doc', patientName: 'Sensitive Name', phone: '+79999999999',
    } as never)
    expect(event.payload).toEqual({ source_event_id: 'appointment-1', status: 'planned', patient_id: 'patient-1', practitioner_id: 'doctor-1' })
    expect(JSON.stringify(event.payload)).not.toMatch(/diagnosis|clinical|private lab|private image|private doc|Sensitive Name|79999999999/i)
  })

  it('normalizes booking and keeps payment unverified', async () => {
    const connector = createMedialogFallbackScaffold()
    const appointment = toMedialogRawEvent({ type: 'appointment', id: 'appointment-1', updatedAt: '2026-10-31T10:00:00Z', status: 'provider-state', patientId: 'patient-1' })
    const [booking] = await connector.normalize({ envelope: envelope(appointment), payload: appointment.payload })
    expect(booking).toMatchObject({ canonicalType: 'booking', nativeStatus: 'provider-state' })
    const payment = toMedialogRawEvent({ type: 'payment', id: 'payment-1', updatedAt: '2026-10-31T11:00:00Z', patientId: 'patient-1', amountMinor: 12_300, currency: 'RUB' })
    const [normalized] = await connector.normalize({ envelope: envelope(payment), payload: payment.payload })
    expect(normalized).toMatchObject({ canonicalType: 'payment', attributes: { amount: { amountMinor: 12_300, currency: 'RUB' }, confirmed: false } })
  })
})
