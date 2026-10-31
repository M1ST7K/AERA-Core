import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createHealthieConnector } from './healthie'
import { FakeHealthie } from './healthie.fake'

const NOW = new Date('2026-10-31T12:00:00.000Z')
const context = (apiKey: string): ConnectorContext => ({
  workspaceId: 'ws-healthie-contract',
  connectionId: 'conn-healthie-contract',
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
  providerEntityType: 'appointment',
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

describeConnectorContract('Healthie', async () => {
  const api = new FakeHealthie()
  const connector = createHealthieConnector({
    config: { environment: 'sandbox', pageSize: 2 },
    transport: api.transport,
  })

  return {
    connector,
    contexts: {
      valid: context('valid-key'),
      invalid: context('invalid-key'),
      expired: context('expired-key'),
      revoked: context('revoked-key'),
    },
    async seed() {
      api.add('providers', { id: 'provider-1', full_name: 'Clinician One' })
      api.add('providers', { id: 'provider-2', full_name: 'Clinician Two' })
      api.add('providers', { id: 'provider-3', full_name: 'Clinician Three' })
      api.add('appointment_types', { id: 'type-1', name: 'Consultation' })
      api.add('appointment_types', { id: 'type-2', name: 'Review' })
      api.add('appointment_types', { id: 'type-3', name: 'Procedure' })
      api.add('locations', { id: 'location-1', location: 'Room One' })
      api.add('locations', { id: 'location-2', location: 'Room Two' })
      api.add('locations', { id: 'location-3', location: 'Room Three' })
      api.add('appointments', {
        id: 'appointment-1',
        user_id: undefined,
        other_party_id: 'provider-1',
        appointment_type_id: 'type-1',
        appointment_location_id: 'location-1',
      })
      api.add('appointments', {
        id: 'appointment-2',
        user_id: undefined,
        other_party_id: 'provider-2',
        appointment_type_id: 'type-2',
        appointment_location_id: 'location-2',
      })
      api.add('appointments', {
        id: 'appointment-3',
        user_id: 9003,
        other_party_id: 'provider-3',
        appointment_type_id: 'type-3',
        appointment_location_id: 'location-3',
        notes: 'must never reach raw AERA payload',
        user: { email: 'private@example.test' },
      })
    },
    async mutate() {
      const row = api.rows.get('appointments')![0] ?? api.add('appointments', { user_id: undefined })
      return String(api.update(row, { pm_status: 'Occurred' })['id'])
    },
    async mutateSilently() {
      const row = api.rows.get('appointments')![1] ?? api.add('appointments', { user_id: undefined })
      return String(api.update(row, { pm_status: 'No-Show' })['id'])
    },
    async deleteOne() {
      const row = api.rows.get('appointments')![0] ?? api.add('appointments', { user_id: undefined })
      const deletedAt = api.tick()
      return String(api.update(row, { deleted_at: deletedAt, pm_status: 'Cancelled' })['id'])
    },
    injectRateLimit: () => api.injectRateLimit(),
    injectTransientFailure: () => api.injectTransientFailure(),
    samples: {
      unknownState: sample('appointment-unknown', 'provider-specific-state'),
      missingOptional: sample('appointment-minimal', 'Booked'),
      withMoney: sample('appointment-contract', 'Booked'),
    },
  }
})
