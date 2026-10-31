import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { FakeSemble } from './semble.fake'
import { createSembleConnector } from './semble'

const NOW = new Date('2026-10-31T12:00:00.000Z')
const context = (token: string): ConnectorContext => ({
  workspaceId: 'ws-semble-contract',
  connectionId: 'conn-semble-contract',
  credentials: { token },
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
  occurredAt: '2026-10-31T11:00:00.000Z',
  providerVersion: '2026-10-31T11:00:00.000Z',
  payload: {
    id: providerEntityId,
    status,
    updated_at: '2026-10-31T11:00:00.000Z',
    ...extra,
  },
})

describeConnectorContract('Semble', async () => {
  const api = new FakeSemble()
  const connector = createSembleConnector({
    config: { environment: 'sandbox', pageSize: 2 },
    transport: api.transport,
  })

  return {
    connector,
    contexts: {
      valid: context('valid-token'),
      invalid: context('invalid-token'),
      expired: context('expired-token'),
      revoked: context('revoked-token'),
    },
    async seed() {
      api.add('users', { id: 'user-1', fullName: 'Clinician One' })
      api.add('users', { id: 'user-2', fullName: 'Clinician Two' })
      api.add('users', { id: 'user-3', fullName: 'Clinician Three' })
      api.add('products', { id: 'product-1', name: 'Consultation' })
      api.add('products', { id: 'product-2', name: 'Review' })
      api.add('products', { id: 'product-3', name: 'Procedure' })
      api.add('bookings', {
        id: 'booking-1',
        patientId: undefined,
        doctor: { id: 'user-1' },
        location: { id: 'room-1' },
        appointment: { id: 'appt-type-1' },
      })
      api.add('bookings', {
        id: 'booking-2',
        patientId: undefined,
        doctor: { id: 'user-2' },
        location: { id: 'room-2' },
        appointment: { id: 'appt-type-2' },
      })
      api.add('bookings', {
        id: 'booking-3',
        patientId: 'patient-3',
        doctor: { id: 'user-3' },
        location: { id: 'room-1' },
        appointment: { id: 'appt-type-1' },
        comments: 'must never reach raw AERA payload',
        patient: { email: 'private@example.test' },
      })
    },
    async mutate() {
      const row = api.rows.get('bookings')![0] ?? api.add('bookings', { patientId: undefined })
      return api.update(row, { status: 'ARRIVED' }).id
    },
    async mutateSilently() {
      const row = api.rows.get('bookings')![1] ?? api.add('bookings', { patientId: undefined })
      return api.update(row, { status: 'NO_SHOW' }).id
    },
    async deleteOne() {
      const row = api.rows.get('bookings')![0] ?? api.add('bookings', { patientId: undefined })
      return api.update(row, { deleted: true, status: 'CANCELLED' }).id
    },
    injectRateLimit: () => api.injectRateLimit(),
    injectTransientFailure: () => api.injectTransientFailure(),
    samples: {
      unknownState: sample('booking-unknown', 'provider-specific-state'),
      missingOptional: sample('booking-minimal', 'BOOKED'),
      withMoney: sample('booking-contract', 'BOOKED'),
    },
  }
})
