import {
  DEFAULT_EGRESS_POLICY,
  type RestConfig,
  type RestTransport,
} from '@aera/connector-rest'
import { describe, expect, it } from 'vitest'
import { fetchBitrix24PipelineCatalog } from './bitrix24-funnel-catalog'

const config: RestConfig = {
  baseUrl: 'https://example.bitrix24.ru/rest',
  auth: { kind: 'path_secret' },
  staticHeaders: {},
  resources: [],
  template: 'bitrix24',
}

function transport(): RestTransport {
  return async (request) => {
    const url = request.url
    if (url.pathname.endsWith('/crm.category.list.json')) {
      expect(url.pathname).toBe('/rest/1/secret/crm.category.list.json')
      expect(url.searchParams.get('entityTypeId')).toBe('2')
      return {
        status: 200,
        headers: {},
        body: {
          result: {
            categories: [
              { id: 7, name: 'Продление', sort: 200 },
              { id: 0, name: 'Общая', sort: 100 },
            ],
          },
        },
      }
    }
    if (url.pathname.endsWith('/crm.status.list.json')) {
      expect(url.searchParams.get('order[SORT]')).toBe('ASC')
      const entity = url.searchParams.get('filter[ENTITY_ID]')
      if (entity === 'DEAL_STAGE')
        return {
          status: 200,
          headers: {},
          body: {
            result: [
              {
                STATUS_ID: 'NEW',
                NAME: 'Новая',
                SORT: '10',
                EXTRA: { SEMANTICS: 'process' },
              },
              {
                STATUS_ID: 'WON',
                NAME: 'Успех',
                SORT: '20',
                EXTRA: { SEMANTICS: 'success' },
              },
            ],
          },
        }
      if (entity === 'DEAL_STAGE_7')
        return {
          status: 200,
          headers: {},
          body: {
            result: [
              {
                STATUS_ID: 'C7:NEW',
                NAME: 'Новая 7',
                SORT: '30',
                EXTRA: { SEMANTICS: 'process' },
              },
              {
                STATUS_ID: 'C7:LOSE',
                NAME: 'Проигрыш 7',
                SORT: '40',
                SEMANTICS: 'F',
              },
            ],
          },
        }
    }
    throw new Error(`Unexpected request ${url.toString()}`)
  }
}

describe('Bitrix24 funnel catalog', () => {
  it('loads provider pipeline names, order and semantic stage state', async () => {
    const result = await fetchBitrix24PipelineCatalog(config, { token: '1/secret' }, {
      policy: DEFAULT_EGRESS_POLICY,
      transport: transport(),
    })

    expect(result).toEqual([
      {
        id: 'default',
        name: 'Общая',
        order: 100,
        stages: [
          { id: 'NEW', name: 'Новая', order: 10, state: 'qualified' },
          { id: 'WON', name: 'Успех', order: 20, state: 'completed' },
        ],
      },
      {
        id: '7',
        name: 'Продление',
        order: 200,
        stages: [
          { id: 'NEW', name: 'Новая 7', order: 30, state: 'qualified' },
          { id: 'LOSE', name: 'Проигрыш 7', order: 40, state: 'lost' },
        ],
      },
    ])
  })

  it('does not call provider metadata methods for another REST template', async () => {
    let calls = 0
    const result = await fetchBitrix24PipelineCatalog(
      { ...config, template: 'retailcrm' },
      { token: '1/secret' },
      {
        policy: DEFAULT_EGRESS_POLICY,
        transport: async () => {
          calls += 1
          throw new Error('must not be called')
        },
      },
    )
    expect(result).toEqual([])
    expect(calls).toBe(0)
  })
})
