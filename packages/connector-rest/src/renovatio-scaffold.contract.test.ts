import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { describe, expect, it } from 'vitest'
import {
  RENOVATIO_API_PATH,
  RENOVATIO_CLOUD_API_ORIGIN,
  RENOVATIO_READ_METHODS,
  RENOVATIO_RESOURCES,
  createRenovatioScaffoldConnector,
  parseRenovatioConfig,
  toRenovatioRawEvent,
  type RenovatioResource,
} from './renovatio-scaffold'
import { FakeRenovatioTransport } from './renovatio-scaffold.fake'

const context = (apiKey: string): ConnectorContext => ({
  workspaceId: 'ws-renovatio',
  connectionId: 'conn-renovatio',
  credentials: { apiKey },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
})

const sample = (
  providerEntityType: RenovatioResource,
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

describe('Renovatio scaffold boundary', () => {
  it('locks the official cloud origin, public path and analytics-safe read methods', () => {
    expect(RENOVATIO_CLOUD_API_ORIGIN).toBe('https://api.rnova.org')
    expect(RENOVATIO_API_PATH).toBe('/api/public/')
    expect(RENOVATIO_READ_METHODS).toEqual({
      clinics: 'getClinics',
      users: 'getUsers',
      services: 'getServices',
      schedule: 'getSchedule',
      appointments: 'getAppointments',
      invoices: 'getInvoices',
      payments: 'getPayments',
    })
    expect(RENOVATIO_RESOURCES).not.toEqual(
      expect.arrayContaining(['documents', 'diagnoses', 'patient_files', 'lab_results']),
    )
  })

  it('defaults to the current cloud API host and allows only root HTTPS on-prem origins', () => {
    expect(parseRenovatioConfig({}).ok).toBe(true)
    const parsed = parseRenovatioConfig({})
    if (parsed.ok) expect(parsed.value.baseUrl).toBe(RENOVATIO_CLOUD_API_ORIGIN)
    expect(parseRenovatioConfig({ baseUrl: 'https://mis.clinic.example', pageSize: 50 }).ok).toBe(
      true,
    )
    for (const baseUrl of [
      'http://mis.clinic.example',
      'https://user:pass@mis.clinic.example',
      'https://mis.clinic.example/api/public',
      'https://mis.clinic.example?api_key=secret',
      'https://mis.clinic.example/#secret',
    ])
      expect(parseRenovatioConfig({ baseUrl }).ok).toBe(false)
  })

  it('drops patient PII and clinical fields from the raw ingestion payload', () => {
    const event = toRenovatioRawEvent(
      'appointments',
      {
        id: 'appointment-1',
        updatedAt: '2026-10-31T10:00:00Z',
        status: 'upcoming',
        patientId: 'patient-42',
        clinicId: 'clinic-1',
        patientName: 'Sensitive Name',
        phone: '+79999999999',
        email: 'patient@example.test',
        diagnosis: 'private diagnosis',
        clinicalNote: 'private note',
        documentHtml: '<p>private</p>',
      } as never,
      '2025-01-01T00:00:00.000Z',
    )
    expect(event?.payload).toEqual({
      id: 'appointment-1',
      updated_at: '2026-10-31T10:00:00.000Z',
      status: 'upcoming',
      clinic_id: 'clinic-1',
      patient_id: 'patient-42',
    })
    expect(JSON.stringify(event?.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|diagnosis|clinical|documentHtml|private/i,
    )
  })
})

describeConnectorContract('Renovatio scaffold', async () => {
  const renovatio = new FakeRenovatioTransport()
  const connector = createRenovatioScaffoldConnector({
    config: { baseUrl: RENOVATIO_CLOUD_API_ORIGIN, pageSize: 2 },
    transport: renovatio,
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
      for (let i = 0; i < 5; i += 1) renovatio.add('clinics', { label: `Clinic ${i + 1}` })
      const clinic = renovatio.rows.get('clinics')![0]!
      const user = renovatio.add('users', { label: 'Doctor A' })
      const service = renovatio.add('services', { label: 'Consultation' })
      renovatio.add('appointments', {
        status: 'upcoming',
        clinicId: clinic.id,
        userId: user.id,
        serviceId: service.id,
        patientId: 'patient-1',
      })
      renovatio.add('payments', {
        patientId: 'patient-1',
        amountMinor: 48_500,
        currency: 'RUB',
      })
      renovatio.add('invoices', {
        patientId: 'patient-1',
        amountMinor: 48_500,
        currency: 'RUB',
      })
      renovatio.add('schedule', { clinicId: clinic.id, userId: user.id })
    },
    async mutate() {
      const row =
        renovatio.rows.get('appointments')![0] ?? renovatio.add('appointments', { status: 'upcoming' })
      return renovatio.update(row, { status: 'completed' }).id
    },
    async mutateSilently() {
      const row =
        renovatio.rows.get('appointments')![0] ?? renovatio.add('appointments', { status: 'upcoming' })
      return renovatio.update(row, { status: 'refused' }).id
    },
    async deleteOne() {
      const row = renovatio.rows.get('clinics')![0] ?? renovatio.add('clinics')
      return renovatio.update(row, { deleted: true }).id
    },
    injectRateLimit: () => renovatio.injectRateLimit(),
    injectTransientFailure: () => renovatio.injectTransientFailure(),
    samples: {
      unknownState: sample('appointments', 'appointment-unknown', {
        id: 'appointment-unknown',
        status: 'provider-specific-state',
      }),
      missingOptional: sample('appointments', 'appointment-minimal', {
        id: 'appointment-minimal',
        status: 'upcoming',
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
