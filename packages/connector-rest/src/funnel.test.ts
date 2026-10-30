import { describe, expect, it } from 'vitest'
import { createRestFunnelProvider } from './funnel'
import type { RestConfig } from './config'
import type { RestTransport } from './connector'

const config: RestConfig = {
  template: 'bitrix24',
  baseUrl: 'https://example.bitrix24.ru/rest',
  auth: { kind: 'path_secret' },
  staticHeaders: {},
  resources: [],
}

function transport(calls: string[]): RestTransport {
  return async (request) => {
    calls.push(request.url.pathname)
    if (request.url.pathname.endsWith('/crm.category.list.json'))
      return {
        status: 200,
        headers: {},
        body: {
          result: {
            categories: [
              { id: 0, name: 'Общая', sort: 10 },
              { id: 1, name: 'Повторные', sort: 20 },
            ],
          },
        },
      }
    if (request.url.pathname.endsWith('/crm.status.list.json')) {
      const extra = request.url.searchParams.get('filter[ENTITY_ID]') === 'DEAL_STAGE_1'
      return {
        status: 200,
        headers: {},
        body: {
          result: extra
            ? [
                { STATUS_ID: 'C1:NEW', NAME: 'Новая 2', SORT: '10', SEMANTICS: 'P' },
                { STATUS_ID: 'C1:WON', NAME: 'Успех 2', SORT: '20', SEMANTICS: 'S' },
              ]
            : [
                { STATUS_ID: 'NEW', NAME: 'Новая', SORT: '10', EXTRA: { SEMANTICS: 'process' } },
                { STATUS_ID: 'WON', NAME: 'Успех', SORT: '20', EXTRA: { SEMANTICS: 'success' } },
                { STATUS_ID: 'LOSE', NAME: 'Провал', SORT: '30', EXTRA: { SEMANTICS: 'failure' } },
              ],
        },
      }
    }
    if (request.url.pathname.endsWith('/crm.stagehistory.list.json'))
      return {
        status: 200,
        headers: {},
        body: {
          result: {
            items: [
              {
                ID: 1,
                OWNER_ID: 42,
                CATEGORY_ID: 1,
                STAGE_ID: 'C1:NEW',
                CREATED_TIME: '2026-09-01T09:00:00+03:00',
              },
              {
                ID: 2,
                OWNER_ID: 42,
                CATEGORY_ID: 1,
                STAGE_ID: 'C1:WON',
                CREATED_TIME: '2026-10-24T09:00:00+03:00',
              },
            ],
          },
          total: 2,
        },
      }
    throw new Error(`unexpected ${request.url}`)
  }
}

describe('REST funnel provider extension', () => {
  it('normalizes pipeline-prefixed stages, semantic states and provider-native history', async () => {
    const calls: string[] = []
    const provider = createRestFunnelProvider(config, { restTransport: transport(calls) })
    expect(provider).not.toBeNull()

    const catalog = await provider!.fetchCatalog({ token: '1/secret' })
    expect(catalog).toEqual([
      {
        id: 'default',
        name: 'Общая',
        order: 10,
        stages: [
          { id: 'NEW', name: 'Новая', order: 10 },
          { id: 'WON', name: 'Успех', order: 20, state: 'completed' },
          { id: 'LOSE', name: 'Провал', order: 30, state: 'lost' },
        ],
      },
      {
        id: '1',
        name: 'Повторные',
        order: 20,
        stages: [
          { id: 'NEW', name: 'Новая 2', order: 10 },
          { id: 'WON', name: 'Успех 2', order: 20, state: 'completed' },
        ],
      },
    ])

    const history = await provider!.fetchHistory({ token: '1/secret' }, catalog)
    expect(history.get('42')).toEqual([
      {
        pipelineId: '1',
        stageId: 'NEW',
        observedAt: '2026-09-01T06:00:00.000Z',
        evidence: 'provider',
        pipelineName: 'Повторные',
        stageName: 'Новая 2',
        order: 10,
      },
      {
        pipelineId: '1',
        stageId: 'WON',
        observedAt: '2026-10-24T06:00:00.000Z',
        evidence: 'provider',
        pipelineName: 'Повторные',
        stageName: 'Успех 2',
        order: 20,
      },
    ])
    expect(calls.filter((path) => path.endsWith('/crm.status.list.json'))).toHaveLength(2)
  })

  it('does not enable the extension for an unrelated REST preset', () => {
    expect(createRestFunnelProvider({ ...config, template: 'other' })).toBeNull()
  })
})
