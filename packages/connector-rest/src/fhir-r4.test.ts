import type { ConnectorContext } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createFhirR4Connector, parseFhirR4Config } from './fhir-r4'
import type { JsonResponse, SafeRequest } from './http'

const ctx: ConnectorContext = {
  workspaceId: 'ws',
  connectionId: 'conn',
  credentials: {},
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

const ok = (body: unknown): JsonResponse => ({
  status: 200,
  headers: {},
  body,
  bytes: 1,
  durationMs: 1,
})

describe('FHIR R4 connector boundaries', () => {
  it('rejects unsafe base URLs and duplicate resources', () => {
    expect(
      parseFhirR4Config({
        baseUrl: 'http://ehr.internal/r4',
        auth: 'none',
        resources: ['Patient'],
      }).ok,
    ).toBe(false)
    expect(
      parseFhirR4Config({
        baseUrl: 'https://user:pass@ehr.example/r4',
        auth: 'none',
        resources: ['Patient'],
      }).ok,
    ).toBe(false)
    expect(
      parseFhirR4Config({
        baseUrl: 'https://ehr.example/r4',
        auth: 'none',
        resources: ['Patient', 'Patient'],
      }).ok,
    ).toBe(false)
  })

  it('requests only minimal Patient elements instead of a clinical patient record', async () => {
    const requests: SafeRequest[] = []
    const transport = async (request: SafeRequest) => {
      requests.push(request)
      if (request.url.pathname.endsWith('/metadata'))
        return ok({
          resourceType: 'CapabilityStatement',
          fhirVersion: '4.0.1',
          rest: [{ resource: [{ type: 'Patient' }] }],
        })
      return ok({ resourceType: 'Bundle', type: 'searchset' })
    }
    const connector = createFhirR4Connector({
      config: {
        baseUrl: 'https://ehr.example/r4',
        auth: 'none',
        resources: ['Patient'],
        pageSize: 50,
      },
      transport,
    })

    await expect(connector.testConnection(ctx)).resolves.toMatchObject({ ok: true })
    await connector.runIncrementalSync(ctx, null)

    const search = requests.find((request) => request.url.pathname.endsWith('/Patient'))
    expect(search).toBeDefined()
    expect(search!.url.searchParams.get('_elements')).toBe('id,meta')
    expect(search!.url.searchParams.get('_lastUpdated')).toBe(`ge${ctx.historyFrom}`)
    expect(search!.url.toString()).not.toMatch(/name|birthDate|address|telecom|photo|communication/i)
  })

  it('refuses a server-provided next page on another origin', async () => {
    const connector = createFhirR4Connector({
      config: {
        baseUrl: 'https://ehr.example/r4',
        auth: 'none',
        resources: ['Patient'],
        pageSize: 50,
      },
      transport: async () =>
        ok({
          resourceType: 'Bundle',
          type: 'searchset',
          entry: [],
          link: [{ relation: 'next', url: 'https://attacker.example/steal' }],
        }),
    })

    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'PROVIDER_SCHEMA_CHANGED',
    })
  })
})
