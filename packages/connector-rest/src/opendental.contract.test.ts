import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createOpenDentalConnector } from './opendental'
import { FakeOpenDental } from './opendental.fake'

const NOW = new Date('2026-10-31T12:00:00.000Z')
const context = (developerKey: string, customerKey: string): ConnectorContext => ({
  workspaceId: 'ws-opendental-contract',
  connectionId: 'conn-opendental-contract',
  credentials: { developerKey, customerKey },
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
  occurredAt: '2026-10-31T12:00:00.000Z',
  providerVersion: '2026-10-31 11:59:00',
  payload: { id: providerEntityId, status, updated_at_local: '2026-10-31 11:59:00', ...extra },
})

describeConnectorContract('Open Dental', async () => {
  const api = new FakeOpenDental()
  const connector = createOpenDentalConnector({
    config: { pageSize: 2 },
    transport: api.transport,
  })

  return {
    connector,
    contexts: {
      valid: context('valid-developer', 'valid-customer'),
      invalid: context('invalid-developer', 'invalid-customer'),
      expired: context('expired-developer', 'expired-customer'),
      revoked: context('revoked-developer', 'revoked-customer'),
    },
    async seed() {
      api.add('providers', { ProvNum: 1, Abbr: 'DOC1' })
      api.add('providers', { ProvNum: 2, Abbr: 'DOC2' })
      api.add('providers', { ProvNum: 3, Abbr: 'DOC3' })
      api.add('clinics', { ClinicNum: 1, Description: 'Clinic A' })
      api.add('clinics', { ClinicNum: 2, Description: 'Clinic B' })
      api.add('clinics', { ClinicNum: 3, Description: 'Clinic C' })
      api.add('appointmenttypes', { AppointmentTypeNum: 1, AppointmentTypeName: 'Consultation' })
      api.add('appointmenttypes', { AppointmentTypeNum: 2, AppointmentTypeName: 'Review' })
      api.add('appointmenttypes', { AppointmentTypeNum: 3, AppointmentTypeName: 'Procedure' })
      api.add('appointments', {
        AptNum: 100,
        PatNum: undefined,
        ProvNum: 1,
        ClinicNum: 1,
        AppointmentTypeNum: 1,
        AptStatus: 'Scheduled',
        AptDateTime: '2026-11-01 10:00:00',
      })
      api.add('appointments', {
        AptNum: 101,
        PatNum: undefined,
        ProvNum: 2,
        ClinicNum: 2,
        AppointmentTypeNum: 2,
        AptStatus: 'Scheduled',
        AptDateTime: '2026-11-02 10:00:00',
      })
      api.add('appointments', {
        AptNum: 102,
        PatNum: 9001,
        ProvNum: 3,
        ClinicNum: 3,
        AppointmentTypeNum: 3,
        AptStatus: 'Scheduled',
        AptDateTime: '2026-11-03 10:00:00',
        Note: 'must be dropped',
        ProcDescript: 'must be dropped',
      })
    },
    async mutate() {
      const row = api.rows.get('appointments')![0] ?? api.add('appointments', { PatNum: undefined })
      return String(api.update(row, { AptStatus: 'Complete' })['AptNum'])
    },
    async mutateSilently() {
      const row = api.rows.get('appointments')![1] ?? api.add('appointments', { PatNum: undefined })
      return String(api.update(row, { AptStatus: 'Broken' })['AptNum'])
    },
    async deleteOne() {
      const row = api.rows.get('appointments')![0] ?? api.add('appointments', { PatNum: undefined })
      return String(api.update(row, { AptStatus: 'Broken' })['AptNum'])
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
