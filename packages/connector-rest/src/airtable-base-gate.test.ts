import { describe, expect, it } from 'vitest'
import { createRestClient, type RestTransport } from './connector'
import { parseRestConfig } from './config'

const BASE = 'app11111111111111'
const TABLE_A = 'tbl11111111111111'
const TABLE_B = 'tbl22222222222222'

function fixture(template: string, path: string, origin = 'https://api.airtable.com/v0') {
  const parsed = parseRestConfig({
    baseUrl: origin,
    template,
    auth: { kind: 'bearer' },
    resources: [{
      key: 'entries', entityType: 'external_task', path,
      responseRoot: 'records', idPath: 'id',
      pagination: { kind: 'none' },
    }],
  })
  if (!parsed.ok) throw new Error('fixture REST config invalid')
  return parsed.value
}

describe('Airtable worker request gate', () => {
  it('routes two distinct table readers through the same authoritative base gate', async () => {
    const calls: string[] = []
    const bases: string[] = []
    const transport: RestTransport = async (request) => {
      calls.push(request.url.pathname)
      return { status: 200, body: { records: [] }, headers: {}, bytes: 0, durationMs: 1 }
    }
    const request = (tableId: string) => {
      const config = fixture('airtable', '/' + BASE + '/' + tableId)
      const client = createRestClient({ config, transport })
      return client.request(config.resources[0]!, {}, null, undefined, undefined, {
        key: tableId,
        providerRequestGate: async (baseId, send) => {
          bases.push(baseId)
          return send()
        },
      })
    }
    await Promise.all([request(TABLE_A), request(TABLE_B)])
    expect(calls).toEqual(['/v0/' + BASE + '/' + TABLE_A, '/v0/' + BASE + '/' + TABLE_B])
    expect(bases).toEqual([BASE, BASE])
  })

  it('does not apply the Airtable rate budget to unrelated REST templates', async () => {
    const requested: string[] = []
    const transport: RestTransport = async () => ({
      status: 200, body: { records: [] }, headers: {}, bytes: 0, durationMs: 1,
    })
    for (const [template, path, url] of [
      ['moysklad', '/entity/order', 'https://api.moysklad.ru/api/remap/1.2'],
      ['generic', '/' + BASE + '/' + TABLE_A, 'https://api.airtable.com/v0'],
    ]) {
      const config = fixture(template, path, url)
      const client = createRestClient({ config, transport })
      await client.request(config.resources[0]!, {}, null, undefined, undefined, {
        key: template,
        providerRequestGate: async (baseId, send) => {
          requested.push(baseId)
          return send()
        },
      })
    }
    expect(requested).toEqual([])
  })
})
