import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createClinikoConnector } from './cliniko'
import { clinikoLink, FakeCliniko } from './cliniko.fake'

const NOW = new Date('2026-01-01T00:00:00.000Z')
const context = (apiKey: string): ConnectorContext => ({
  workspaceId: 'ws-cliniko',
  connectionId: 'conn-cliniko',
  credentials: { apiKey },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => NOW,
  logger: { info() {}, warn() {}, error() {} },
})

const sample = (
  providerEntityId: string,
  status: string,
  extra: Record<string, unknown> = {},
): RawConnectorEvent => ({
  providerEntityType: 'booking',
  providerEntityId,
  eventType: 'updated',
  occurredAt: '2026-01-02T10:00:00.000Z',
  providerVersion: '2026-01-02T09:00:00.000Z',
  payload: { id: providerEntityId, status, ...extra },
})

describeConnectorContract('Cliniko', async () => {
  const api = new FakeCliniko()
  const connector = createClinikoConnector({ config: { pageSize: 2 }, transport: api.transport })

  return {
    connector,
    contexts: {
      valid: context('valid-us1'),
      invalid: context('invalid-us1'),
      expired: context('expired-us1'),
      revoked: context('revoked-us1'),
    },
    async seed() {
      const businesses = [
        api.add('businesses', { name: 'Clinic A' }),
        api.add('businesses', { name: 'Clinic B' }),
        api.add('businesses', { name: 'Clinic C' }),
      ]
      const practitioners = [
        api.add('practitioners', { display_name: 'Practitioner A' }),
        api.add('practitioners', { display_name: 'Practitioner B' }),
        api.add('practitioners', { display_name: 'Practitioner C' }),
      ]
      const types = [
        api.add('appointment_types', { name: 'Consultation' }),
        api.add('appointment_types', { name: 'Review' }),
        api.add('appointment_types', { name: 'Procedure' }),
      ]

      api.add('bookings', {
        starts_at: '2026-02-01T10:00:00.000Z',
        patient_ids: [],
        practitioner: clinikoLink('us1', 'practitioners', practitioners[0]!.id),
        business: clinikoLink('us1', 'businesses', businesses[0]!.id),
        appointment_type: clinikoLink('us1', 'appointment_types', types[0]!.id),
      })
      api.add('bookings', {
        starts_at: '2026-02-02T10:00:00.000Z',
        patient_ids: [],
        practitioner: clinikoLink('us1', 'practitioners', practitioners[1]!.id),
        business: clinikoLink('us1', 'businesses', businesses[1]!.id),
        appointment_type: clinikoLink('us1', 'appointment_types', types[1]!.id),
      })
      for (let i = 0; i < 3; i += 1)
        api.add('bookings', {
          starts_at: `2026-02-0${i + 3}T10:00:00.000Z`,
          patient_ids: [String(10_000 + i)],
          practitioner: clinikoLink('us1', 'practitioners', practitioners[2]!.id),
          business: clinikoLink('us1', 'businesses', businesses[2]!.id),
          appointment_type: clinikoLink('us1', 'appointment_types', types[2]!.id),
          patient_name: 'Sensitive Patient',
          notes: 'Clinical/free-text note',
          treatment_note_status: 20,
        })
    },
    async mutate() {
      const row = api.rows.get('bookings')![0] ?? api.add('bookings', { patient_ids: [] })
      return api.update(row, { patient_arrived: true }).id
    },
    async mutateSilently() {
      const row = api.rows.get('bookings')![1] ?? api.add('bookings', { patient_ids: [] })
      return api.update(row, { did_not_arrive: true }).id
    },
    async deleteOne() {
      const row = api.rows.get('bookings')![0] ?? api.add('bookings', { patient_ids: [] })
      return api.update(row, { deleted_at: api.tick() }).id
    },
    injectRateLimit: () => api.injectRateLimit(),
    injectTransientFailure: () => api.injectTransientFailure(),
    samples: {
      unknownState: sample('booking-unknown', 'provider-specific-state'),
      missingOptional: sample('booking-minimal', 'booked'),
      withMoney: sample('booking-contract', 'booked'),
    },
  }
})
