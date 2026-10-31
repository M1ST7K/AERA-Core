import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { describe, expect, it } from 'vitest'
import {
  MEDODS_API_PREFIX,
  MEDODS_V2_RESOURCES,
  createMedodsScaffoldConnector,
  parseMedodsConfig,
  type MedodsResource,
} from './medods-scaffold'
import { FakeMedodsTransport } from './medods-scaffold.fake'

const context = (apiKey: string): ConnectorContext => ({
  workspaceId: 'ws-medods',
  connectionId: 'conn-medods',
  credentials: { apiKey },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
})

const sample = (
  providerEntityType: MedodsResource,
  providerEntityId: string,
  payload: Record<string, unknown>,
): RawConnectorEvent => ({
  providerEntityType,
  providerEntityId,
  eventType: 'updated',
  occurredAt: '2026-01-02T10:00:00.000Z',
  providerVersion: '2026-01-02T10:00:01.000Z',
  payload,
})

describe('MEDODS scaffold boundary', () => {
  it('uses only public API V2 resource names and never contains clinical/file endpoints', () => {
    expect(MEDODS_API_PREFIX).toBe('/api/v2/')
    expect(MEDODS_V2_RESOURCES).toEqual(
      expect.arrayContaining([
        'appointments',
        'clients',
        'entry_types',
        'entries',
        'payments',
        'orders',
        'clinics',
        'users',
        'attraction_sources',
        'schedule',
      ]),
    )
    expect(MEDODS_V2_RESOURCES).not.toEqual(
      expect.arrayContaining(['remote_files', 'treatment_plans', 'treatment_entries']),
    )
  })

  it('accepts only HTTPS instance origins without credentials, path, query or fragment', () => {
    expect(parseMedodsConfig({ instanceUrl: 'https://clinic.example', pageSize: 100 }).ok).toBe(true)
    for (const instanceUrl of [
      'http://clinic.example',
      'https://user:pass@clinic.example',
      'https://clinic.example/api/v2',
      'https://clinic.example?token=x',
      'https://clinic.example/#x',
    ])
      expect(parseMedodsConfig({ instanceUrl, pageSize: 100 }).ok).toBe(false)
  })
})

describeConnectorContract('MEDODS scaffold', async () => {
  const medods = new FakeMedodsTransport()
  const connector = createMedodsScaffoldConnector({
    config: { instanceUrl: 'https://clinic.example', pageSize: 2 },
    transport: medods,
  })

  return {
    connector,
    contexts: {
      valid: context('valid'),
      invalid: context('invalid'),
      expired: context('expired'),
      revoked: context('revoked'),
    },
    async seed() {
      for (let i = 0; i < 5; i += 1) medods.add('clients')
      const user = medods.add('users')
      const clinic = medods.add('clinics', { label: 'Clinic A' })
      const service = medods.add('entry_types', { label: 'Consultation' })
      const client = medods.rows.get('clients')![0]!
      medods.add('appointments', {
        status: 'planned',
        clientId: client.id,
        userId: user.id,
        clinicId: clinic.id,
        entryTypeId: service.id,
      })
      medods.add('payments', {
        clientId: client.id,
        amountMinor: 48_500,
        currency: 'RUB',
      })
      medods.add('entries', { clientId: client.id, userId: user.id, entryTypeId: service.id })
      medods.add('orders', { clientId: client.id })
      medods.add('attraction_sources', { label: 'Search' })
      medods.add('schedule', { userId: user.id, clinicId: clinic.id })
    },
    async mutate() {
      const row =
        medods.rows.get('appointments')![0] ?? medods.add('appointments', { status: 'planned' })
      return medods.update(row, { status: 'arrived' }).id
    },
    async mutateSilently() {
      const row =
        medods.rows.get('appointments')![0] ?? medods.add('appointments', { status: 'planned' })
      return medods.update(row, { status: 'completed' }).id
    },
    async deleteOne() {
      const row = medods.rows.get('clients')![0] ?? medods.add('clients')
      return medods.update(row, { deleted: true }).id
    },
    injectRateLimit: () => medods.injectRateLimit(),
    injectTransientFailure: () => medods.injectTransientFailure(),
    samples: {
      unknownState: sample('appointments', 'appointment-unknown', {
        id: 'appointment-unknown',
        status: 'provider-specific-state',
      }),
      missingOptional: sample('appointments', 'appointment-minimal', {
        id: 'appointment-minimal',
        status: 'planned',
      }),
      withMoney: sample('payments', 'payment-1', {
        id: 'payment-1',
        amount_minor: 48_500,
        currency: 'RUB',
        confirmed: false,
      }),
    },
  }
})
