import { describe, expect, it } from 'vitest'
import { createRestClient, type RestTransport } from './connector'
import { parseRestConfig } from './config'
import type { JsonResponse, SafeRequest } from './http'

const response = (body: unknown): JsonResponse => ({
  status: 200,
  headers: {},
  body,
  bytes: 0,
  durationMs: 1,
})

function configOf(raw: unknown) {
  const parsed = parseRestConfig(raw)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return parsed.value
}

const nextUrlResource = {
  key: 'items',
  entityType: 'opportunity',
  path: '/items',
  responseRoot: 'value',
  pagination: { kind: 'next_url', nextUrlPath: '@odata.nextLink' },
  idPath: 'id',
}

describe('provider next-link pagination', () => {
  it('follows Dataverse @odata.nextLink without rebuilding the initial query', async () => {
    const requests: SafeRequest[] = []
    const next =
      'https://tenant.crm.dynamics.com/api/data/v9.2/opportunities?$select=opportunityid&$skiptoken=%3Ccookie%20page%3D%222%22%20/%3E'
    const transport: RestTransport = async (request) => {
      requests.push(request)
      return requests.length === 1
        ? response({
            value: [{ opportunityid: '1' }],
            '@odata.nextLink': next,
          })
        : response({ value: [{ opportunityid: '2' }] })
    }
    const config = configOf({
      baseUrl: 'https://tenant.crm.dynamics.com',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'opportunities',
          entityType: 'opportunity',
          path: '/api/data/v9.2/opportunities',
          query: { '$select': 'opportunityid,name', '$filter': 'modifiedon ge {{since}}' },
          responseRoot: 'value',
          pagination: { kind: 'next_url', nextUrlPath: '@odata.nextLink' },
          pageSize: 200,
          fixedPageSize: 5_000,
          idPath: 'opportunityid',
          updatedAtPath: 'modifiedon',
        },
      ],
    })
    const client = createRestClient({ config, transport })
    const first = await client.fetchPage(
      config.resources[0]!,
      { token: 'secret' },
      null,
      '2026-10-01T00:00:00Z',
      new Date('2026-10-15T00:00:00Z'),
    )
    expect(first.next).toEqual({ nextUrl: next })

    await client.fetchPage(
      config.resources[0]!,
      { token: 'secret' },
      first.next,
      '2026-10-01T00:00:00Z',
      new Date('2026-10-15T00:00:00Z'),
    )
    expect(requests[1]!.url.toString()).toBe(next)
    expect(requests[1]!.url.searchParams.has('$filter')).toBe(false)
    expect(requests[1]!.headers['authorization']).toBe('Bearer secret')
  })

  it('resolves Salesforce relative nextRecordsUrl on the configured origin', async () => {
    const requests: SafeRequest[] = []
    const transport: RestTransport = async (request) => {
      requests.push(request)
      return requests.length === 1
        ? response({
            records: [{ Id: '0061' }],
            nextRecordsUrl: '/services/data/v68.0/query/01gxx-2000',
          })
        : response({ records: [{ Id: '0062' }] })
    }
    const config = configOf({
      baseUrl: 'https://acme.my.salesforce.com',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'opportunities',
          entityType: 'opportunity',
          path: '/services/data/v68.0/query',
          query: { q: 'SELECT Id FROM Opportunity' },
          responseRoot: 'records',
          pagination: { kind: 'next_url', nextUrlPath: 'nextRecordsUrl' },
          pageSize: 200,
          fixedPageSize: 2_000,
          idPath: 'Id',
        },
      ],
    })
    const client = createRestClient({ config, transport })
    const first = await client.fetchPage(config.resources[0]!, { token: 'secret' }, null)
    expect(first.next).toEqual({
      nextUrl: 'https://acme.my.salesforce.com/services/data/v68.0/query/01gxx-2000',
    })
    await client.fetchPage(config.resources[0]!, { token: 'secret' }, first.next)
    expect(requests[1]!.url.pathname).toBe('/services/data/v68.0/query/01gxx-2000')
    expect(requests[1]!.url.search).toBe('')
  })

  it('rejects a provider next link that would send credentials to another origin', async () => {
    const requests: SafeRequest[] = []
    const transport: RestTransport = async (request) => {
      requests.push(request)
      return response({ value: [{ id: '1' }], '@odata.nextLink': 'https://evil.example/next' })
    }
    const config = configOf({
      baseUrl: 'https://tenant.crm.dynamics.com',
      auth: { kind: 'bearer' },
      resources: [nextUrlResource],
    })
    const client = createRestClient({ config, transport })
    await expect(
      client.fetchPage(config.resources[0]!, { token: 'secret' }, null),
    ).rejects.toMatchObject({ code: 'PROVIDER_SCHEMA_CHANGED' })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url.origin).toBe('https://tenant.crm.dynamics.com')
  })

  it('rejects auth modes that would mutate an exact provider next URL', () => {
    const authModes = [
      { kind: 'query_param', paramName: 'api_key' },
      { kind: 'path_secret' },
      { kind: 'oauth2', client: 'test', paramName: 'access_token' },
    ]
    for (const auth of authModes) {
      const parsed = parseRestConfig({
        baseUrl: 'https://provider.example',
        auth,
        resources: [nextUrlResource],
      })
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.errors['auth.kind']).toBe('NEXT_URL_REQUIRES_HEADER_AUTH')
    }
  })
})
