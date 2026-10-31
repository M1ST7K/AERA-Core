import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createFhirR4Connector, type FhirR4ResourceType } from './fhir-r4'
import { RestHttpError, type JsonResponse, type SafeRequest } from './http'

const BASE = 'https://fhir.example.test/r4'
const START = Date.parse('2026-01-01T00:00:00.000Z')
const RESOURCES: FhirR4ResourceType[] = [
  'Patient',
  'Practitioner',
  'Location',
  'Appointment',
  'Encounter',
  'HealthcareService',
  'Invoice',
  'PaymentNotice',
  'Schedule',
]

type FhirRow = Record<string, unknown> & {
  resourceType: FhirR4ResourceType
  id: string
  meta: { versionId: string; lastUpdated: string }
}

class FakeFhir {
  readonly rows = new Map<FhirR4ResourceType, FhirRow[]>(RESOURCES.map((r) => [r, []]))
  private sequence = 0
  private clock = START
  private failure: 'rate' | 'network' | null = null

  tick() {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(resourceType: FhirR4ResourceType, extra: Record<string, unknown> = {}): FhirRow {
    const id = `${resourceType}-${++this.sequence}`
    const row: FhirRow = {
      resourceType,
      id,
      meta: { versionId: '1', lastUpdated: this.tick() },
      ...extra,
    }
    this.rows.get(resourceType)!.push(row)
    return row
  }

  update(row: FhirRow, extra: Record<string, unknown> = {}): FhirRow {
    row.meta = {
      versionId: String(Number(row.meta.versionId || '1') + 1),
      lastUpdated: this.tick(),
    }
    Object.assign(row, extra)
    return row
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  transport = async (request: SafeRequest): Promise<JsonResponse> => {
    if (this.failure === 'network') {
      this.failure = null
      throw new RestHttpError('NETWORK')
    }
    if (this.failure === 'rate') {
      this.failure = null
      return {
        status: 429,
        headers: { 'retry-after': '3' },
        body: null,
        bytes: 0,
        durationMs: 1,
      }
    }

    const auth = request.headers['Authorization'] ?? request.headers['authorization']
    if (auth !== 'Bearer valid') {
      const token = typeof auth === 'string' ? auth.replace(/^Bearer\s+/, '') : ''
      const marker = token === 'expired' ? 'expired' : token === 'revoked' ? 'revoked' : 'invalid'
      return {
        status: 401,
        headers: { 'www-authenticate': `Bearer error="${marker}"` },
        body: null,
        bytes: 0,
        durationMs: 1,
      }
    }

    const path = request.url.pathname.replace(/^\/r4\/?/, '')
    if (path === 'metadata') {
      return this.ok({
        resourceType: 'CapabilityStatement',
        fhirVersion: '4.0.1',
        rest: [{ resource: RESOURCES.map((type) => ({ type })) }],
      })
    }

    const resourceType = RESOURCES.find((type) => type === path)
    if (!resourceType) return this.ok({ resourceType: 'Bundle', type: 'searchset' })
    const count = Number(request.url.searchParams.get('_count') ?? '2')
    const page = Number(request.url.searchParams.get('page') ?? '1')
    const sinceRaw = request.url.searchParams.get('_lastUpdated') ?? ''
    const since = sinceRaw.startsWith('ge') ? Date.parse(sinceRaw.slice(2)) : Number.NEGATIVE_INFINITY
    const all = [...this.rows.get(resourceType)!]
      .filter((row) => Date.parse(row.meta.lastUpdated) >= since)
      .sort((a, b) =>
        a.meta.lastUpdated === b.meta.lastUpdated
          ? a.id.localeCompare(b.id)
          : a.meta.lastUpdated.localeCompare(b.meta.lastUpdated),
      )
    const start = (page - 1) * count
    const pageRows = all.slice(start, start + count)
    const body: Record<string, unknown> = {
      resourceType: 'Bundle',
      type: 'searchset',
      ...(pageRows.length ? { entry: pageRows.map((resource) => ({ resource })) } : {}),
    }
    if (start + count < all.length) {
      const next = new URL(request.url)
      next.searchParams.set('page', String(page + 1))
      body['link'] = [{ relation: 'next', url: next.toString() }]
    }
    return this.ok(body)
  }

  private ok(body: unknown): JsonResponse {
    return { status: 200, headers: {}, body, bytes: 1, durationMs: 1 }
  }
}

const context = (token: string): ConnectorContext => ({
  workspaceId: 'ws-fhir',
  connectionId: 'conn-fhir',
  credentials: { accessToken: token },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
})

const sample = (
  providerEntityType: FhirR4ResourceType,
  providerEntityId: string,
  payload: Record<string, unknown>,
): RawConnectorEvent => ({
  providerEntityType,
  providerEntityId,
  eventType: 'updated',
  occurredAt: '2026-01-02T00:00:00.000Z',
  providerVersion: '2',
  payload,
})

describeConnectorContract('FHIR R4', async () => {
  const fhir = new FakeFhir()
  const connector = createFhirR4Connector({
    config: { baseUrl: BASE, auth: 'bearer', resources: RESOURCES, pageSize: 2 },
    transport: fhir.transport,
    maxPagesPerBatch: 1,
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
      for (let i = 0; i < 5; i += 1) fhir.add('Patient')
      const practitioner = fhir.add('Practitioner')
      const location = fhir.add('Location', { name: 'Clinic A' })
      fhir.add('HealthcareService', { name: 'Consultation' })
      const patient = fhir.rows.get('Patient')![0]!
      fhir.add('Appointment', {
        status: 'booked',
        start: '2026-02-01T10:00:00.000Z',
        participant: [
          { actor: { reference: `Patient/${patient.id}` } },
          { actor: { reference: `Practitioner/${practitioner.id}` } },
          { actor: { reference: `Location/${location.id}` } },
        ],
      })
      fhir.add('PaymentNotice', {
        status: 'active',
        paymentDate: '2026-02-01',
        amount: { value: 485, currency: 'RUB' },
      })
    },
    async mutate() {
      const row = fhir.rows.get('Appointment')![0] ?? fhir.add('Appointment', { status: 'booked' })
      return fhir.update(row, { status: 'arrived' }).id
    },
    async mutateSilently() {
      const row = fhir.rows.get('Appointment')![0] ?? fhir.add('Appointment', { status: 'booked' })
      return fhir.update(row, { status: 'fulfilled' }).id
    },
    async deleteOne() {
      const row = fhir.rows.get('Patient')!.pop() ?? fhir.add('Patient')
      return row.id
    },
    injectRateLimit: () => fhir.injectRateLimit(),
    injectTransientFailure: () => fhir.injectTransientFailure(),
    samples: {
      unknownState: sample('Appointment', 'appointment-unknown', {
        id: 'appointment-unknown',
        status: 'provider-specific-state',
      }),
      missingOptional: sample('Appointment', 'appointment-minimal', {
        id: 'appointment-minimal',
        status: 'booked',
      }),
      withMoney: sample('PaymentNotice', 'payment-1', {
        id: 'payment-1',
        amount_minor: 48_500,
        currency: 'RUB',
        confirmed: false,
      }),
    },
  }
})
