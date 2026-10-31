import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createDrChronoConnector } from './drchrono'
import { FakeDrChrono } from './drchrono.fake'

const NOW = new Date('2026-10-31T12:00:00.000Z')
const context = (accessToken: string): ConnectorContext => ({
  workspaceId: 'ws-drchrono-contract',
  connectionId: 'conn-drchrono-contract',
  credentials: { accessToken, oauthLifecycle: 'access_only' },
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

describeConnectorContract('DrChrono', async () => {
  const api = new FakeDrChrono()
  const connector = createDrChronoConnector({ config: { pageSize: 2 }, transport: api.transport })

  return {
    connector,
    contexts: {
      valid: context('valid-access'),
      invalid: context('invalid-access'),
      expired: context('expired-access'),
      revoked: context('revoked-access'),
    },
    async seed() {
      for (let index = 1; index <= 3; index += 1) {
        api.add('doctors', { id: index, first_name: 'Clinician', last_name: String(index) })
        api.add('offices', { id: index, name: `Office ${index}`, doctor: index })
        api.add('appointment_profiles', { id: index, name: `Consultation ${index}` })
        api.add('appointments', {
          id: index,
          patient: index === 3 ? 9003 : undefined,
          doctor: index,
          office: index,
          profile: index,
        })
      }
    },
    async mutate() {
      const row = api.rows.get('appointments')![0] ?? api.add('appointments')
      return String(api.update(row, { status: 'Complete' })['id'])
    },
    async mutateSilently() {
      const row = api.rows.get('appointments')![1] ?? api.add('appointments')
      return String(api.update(row, { status: 'No Show' })['id'])
    },
    async deleteOne() {
      const row = api.rows.get('appointments')![0] ?? api.add('appointments')
      return String(api.update(row, { deleted_flag: true, status: 'Cancelled' })['id'])
    },
    injectRateLimit: () => api.injectRateLimit(),
    injectTransientFailure: () => api.injectTransientFailure(),
    samples: {
      unknownState: sample('appointment-unknown', 'provider-specific-state'),
      missingOptional: sample('appointment-minimal', 'Scheduled'),
      withMoney: sample('appointment-contract', 'Scheduled'),
    },
  }
})
