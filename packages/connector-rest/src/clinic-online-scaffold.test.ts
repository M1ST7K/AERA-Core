import { createRawEnvelope, type ConnectorContext, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  CLINIC_ONLINE_ECOSYSTEM,
  CLINIC_ONLINE_SCAFFOLD_CAPABILITIES,
  createClinicOnlineScaffoldConnector,
  toClinicOnlineRawEvent,
} from './clinic-online-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-clinic-online', connectionId: 'conn-clinic-online', credentials: {}, config: {},
  historyFrom: '2025-01-01T00:00:00.000Z', now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}
function envelope(event: RawConnectorEvent) {
  return createRawEnvelope({ id: `raw-${event.providerEntityType}-${event.providerEntityId}`, workspaceId: ctx.workspaceId, connectionId: ctx.connectionId, providerKey: 'clinic-online', providerVersion: '0.1.0-scaffold', connectorVersion: '0.1.0-scaffold', mappingVersion: null, event, receivedAt: ctx.now().toISOString() })
}

describe('Clinic Online / 1denta operational scaffold', () => {
  it('records the ecosystem relationship without assuming SQNS wire compatibility', () => {
    expect(CLINIC_ONLINE_ECOSYSTEM).toBe('1denta')
    expect(CLINIC_ONLINE_SCAFFOLD_CAPABILITIES).toMatchObject({
      patients: true, practitioners: true, services: true, appointments: true, schedules: true,
      payments: false, invoices: false, verifiedRevenue: false, polling: false, webhooks: false,
    })
  })

  it('fails closed instead of inheriting an unverified SQNS API contract', async () => {
    const connector = createClinicOnlineScaffoldConnector()
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({ ok: false, code: 'VALIDATION_FAILED' })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })

  it('drops patient contact and clinical/dental data', () => {
    const event = toClinicOnlineRawEvent({
      type: 'appointment', id: 'appointment-1', updatedAt: '2026-10-31T10:00:00Z', status: 'confirmed',
      patientId: 'patient-1', practitionerId: 'doctor-1', serviceId: 'service-1',
      patientName: 'Sensitive Name', phone: '+79999999999', email: 'patient@example.test', diagnosis: 'private diagnosis', clinicalNote: 'private note', treatmentPlan: 'private plan', dentalFormula: 'private dental', medicalImage: 'private image',
    } as never)
    expect(event.payload).toEqual({ source_event_id: 'appointment-1', status: 'confirmed', patient_id: 'patient-1', practitioner_id: 'doctor-1', service_id: 'service-1' })
    expect(JSON.stringify(event.payload)).not.toMatch(/Sensitive Name|79999999999|patient@example|diagnosis|clinical|private plan|private dental|private image/i)
  })

  it('normalizes practitioner, service and appointment while keeping schedule raw', async () => {
    const connector = createClinicOnlineScaffoldConnector()
    const appointment = toClinicOnlineRawEvent({ type: 'appointment', id: 'appointment-1', updatedAt: '2026-10-31T10:00:00Z', status: 'provider-state', patientId: 'patient-1', practitionerId: 'doctor-1', serviceId: 'service-1' })
    const [booking] = await connector.normalize({ envelope: envelope(appointment), payload: appointment.payload })
    expect(booking).toMatchObject({ canonicalType: 'booking', nativeStatus: 'provider-state', relations: { customer: { providerEntityId: 'patient-1' }, staff: { providerEntityId: 'doctor-1' }, product: { providerEntityId: 'service-1' } } })
    const slot = toClinicOnlineRawEvent({ type: 'schedule_slot', id: 'slot-1', updatedAt: '2026-10-31T09:00:00Z', startsAt: '2026-11-01T10:00:00Z' })
    expect(await connector.normalize({ envelope: envelope(slot), payload: slot.payload })).toEqual([])
  })
})
