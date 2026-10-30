import { DEFAULT_EGRESS_POLICY, type RestConfig, type RestTransport } from '@aera/connector-rest'
import { describe, expect, it } from 'vitest'
import { fetchBitrix24DealStageHistory, fetchBitrix24PipelineCatalog } from './bitrix24-funnel'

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
    if (url.pathname.endsWith('/crm.category.list.json'))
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
    if (url.pathname.endsWith('/crm.status.list.json')) {
      const entity = url.searchParams.get('filter[ENTITY_ID]')
      if (entity === 'DEAL_STAGE')
        return {
          status: 200,
          headers: {},
          body: {
            result: [
              { STATUS_ID: 'NEW', NAME: 'Новая', SORT: '10', EXTRA: { SEMANTICS: 'process' } },
              { STATUS_ID: 'WON', NAME: 'Успех', SORT: '20', EXTRA: { SEMANTICS: 'success' } },
            ],
          },
        }
      if (entity === 'DEAL_STAGE_7')
        return {
          status: 200,
          headers: {},
          body: {
            result: [
              { STATUS_ID: 'C7:NEW', NAME: 'Новая 7', SORT: '30', EXTRA: { SEMANTICS: 'process' } },
              { STATUS_ID: 'C7:LOSE', NAME: 'Проигрыш 7', SORT: '40', SEMANTICS: 'F' },
            ],
          },
        }
    }
    if (url.pathname.endsWith('/crm.stagehistory.list.json')) {
      expect(url.searchParams.get('entityTypeId')).toBe('2')
      expect(url.searchParams.get('order[ID]')).toBe('ASC')
      const start = Number(url.searchParams.get('start') ?? '0')
      if (start === 0)
        return {
          status: 200,
          headers: {},
          body: {
            result: {
              items: [
                {
                  ID: 1,
                  OWNER_ID: 42,
                  CATEGORY_ID: 0,
                  STAGE_ID: 'NEW',
                  CREATED_TIME: '2026-10-01T10:00:00+03:00',
                },
                {
                  ID: 2,
                  OWNER_ID: 42,
                  CATEGORY_ID: 7,
                  STAGE_ID: 'C7:NEW',
                  CREATED_TIME: '2026-10-02T10:00:00+03:00',
                },
                {
                  ID: 3,
                  OWNER_ID: 42,
                  CATEGORY_ID: 7,
                  STAGE_ID: 'C7:NEW',
                  CREATED_TIME: '2026-10-02T11:00:00+03:00',
                },
              ],
            },
            total: 3,
          },
        }
      throw new Error(`unexpected history offset ${start}`)
    }
    throw new Error(`Unexpected request ${url.toString()}`)
  }
}

describe('Bitrix24 funnel metadata', () => {
  it('loads provider pipeline names/order and only non-ambiguous semantic states', async () => {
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
          { id: 'NEW', name: 'Новая', order: 10 },
          { id: 'WON', name: 'Успех', order: 20, state: 'completed' },
        ],
      },
      {
        id: '7',
        name: 'Продление',
        order: 200,
        stages: [
          { id: 'NEW', name: 'Новая 7', order: 30 },
          { id: 'LOSE', name: 'Проигрыш 7', order: 40, state: 'lost' },
        ],
      },
    ])
  })

  it('imports native history, normalizes C<N>: and removes consecutive duplicates', async () => {
    const catalog = await fetchBitrix24PipelineCatalog(config, { token: '1/secret' }, {
      policy: DEFAULT_EGRESS_POLICY,
      transport: transport(),
    })
    const history = await fetchBitrix24DealStageHistory(config, { token: '1/secret' }, catalog, {
      policy: DEFAULT_EGRESS_POLICY,
      transport: transport(),
    })
    expect(history.get('42')).toEqual([
      {
        pipelineId: 'default',
        stageId: 'NEW',
        observedAt: '2026-10-01T07:00:00.000Z',
        evidence: 'provider',
        pipelineName: 'Общая',
        stageName: 'Новая',
        order: 10,
      },
      {
        pipelineId: '7',
        stageId: 'NEW',
        observedAt: '2026-10-02T07:00:00.000Z',
        evidence: 'provider',
        pipelineName: 'Продление',
        stageName: 'Новая 7',
        order: 30,
      },
    ])
  })

  it('does not call provider methods for another REST template', async () => {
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
