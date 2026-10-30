import type { RestTransport } from '@aera/connector-rest'
import { defineCapabilities, type CanonicalRecord, type Connection, type SyncJob } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { createFunnelEnrichmentHook } from './funnel-enrichment'

const connection = (marker?: string, catalogFetchedAt?: string): Connection => ({
  id: 'conn-bitrix',
  workspaceId: 'ws',
  kind: 'business',
  position: 1,
  providerKey: 'rest',
  providerVersion: '1.0.0',
  displayName: 'Bitrix24',
  accountDescriptor: 'example.bitrix24.ru',
  category: 'crm',
  capabilities: defineCapabilities({
    leads: true,
    opportunities: true,
    expectedValue: true,
    customStatuses: true,
    historicalSync: true,
    incrementalSync: true,
    polling: true,
  }),
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
  config: {
    template: 'bitrix24',
    baseUrl: 'https://example.bitrix24.ru/rest',
    auth: { kind: 'path_secret' },
    staticHeaders: {},
    resources: [],
    ...(marker ? { bitrixStageHistoryBackfilledAt: marker } : {}),
    ...(catalogFetchedAt ? { bitrixPipelineCatalogFetchedAt: catalogFetchedAt } : {}),
    ...(catalogFetchedAt
      ? {
          pipelineCatalog: [
            {
              id: 'default',
              name: 'Общая',
              order: 0,
              stages: [
                { id: 'NEW', name: 'Новая', order: 10 },
                { id: 'WON', name: 'Успех', order: 20, state: 'completed' },
              ],
            },
          ],
        }
      : {}),
  },
})

const record = (): CanonicalRecord => ({
  id: 'rec-deal-42',
  workspaceId: 'ws',
  connectionId: 'conn-bitrix',
  canonicalType: 'opportunity',
  source: { providerEntityType: 'deals', providerEntityId: '42' },
  state: 'created',
  nativeStatus: 'NEW',
  mappingVersion: 1,
  attributes: {
    funnelStage: { pipelineId: 'default', stageId: 'NEW', observedAt: '2026-10-20T10:00:00.000Z' },
    stageHistory: [
      {
        pipelineId: 'default',
        stageId: 'NEW',
        observedAt: '2026-10-20T10:00:00.000Z',
        evidence: 'observed',
      },
      {
        pipelineId: 'default',
        stageId: 'WON',
        observedAt: '2026-10-25T10:00:00.000Z',
        evidence: 'observed',
      },
    ],
  },
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: ['status'],
  occurredAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-10-25T10:00:00.000Z',
  deleted: false,
  provenance: { provider: 'rest', connectorVersion: '1.0.0' },
})

function job(): SyncJob {
  return {
    startedAt: '2026-10-30T10:00:01.000Z',
    finishedAt: null,
  } as SyncJob
}

function providerTransport(calls: string[]): RestTransport {
  return async (request) => {
    calls.push(request.url.pathname)
    if (request.url.pathname.endsWith('/crm.category.list.json'))
      return {
        status: 200,
        headers: {},
        body: { result: { categories: [{ id: 0, name: 'Общая', sort: 10 }] } },
      }
    if (request.url.pathname.endsWith('/crm.status.list.json'))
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
                CATEGORY_ID: 0,
                STAGE_ID: 'NEW',
                CREATED_TIME: '2026-09-01T09:00:00+03:00',
              },
              {
                ID: 2,
                OWNER_ID: 42,
                CATEGORY_ID: 0,
                STAGE_ID: 'WON',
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

function repo(initialConnection: Connection, initialRecord: CanonicalRecord) {
  let savedConnection = initialConnection
  let savedRecord = initialRecord
  const value = {
    getConnection: async () => savedConnection,
    saveConnection: async (next: Connection) => {
      savedConnection = next
    },
    listRecords: async () => [savedRecord],
    getRecordByRef: async () => savedRecord,
    saveRecord: async (next: CanonicalRecord) => {
      savedRecord = next
    },
  } as unknown as WorkspaceRepository
  return {
    value,
    connection: () => savedConnection,
    record: () => savedRecord,
  }
}

const lease = async () => undefined

describe('Bitrix24 post-sync funnel enrichment', () => {
  it('backfills an existing connection and merges native history with later observed evidence', async () => {
    const calls: string[] = []
    const state = repo(connection(), record())
    const hook = createFunnelEnrichmentHook({ restTransport: providerTransport(calls) })
    await hook({
      repo: state.value,
      connection: connection(),
      credentials: { token: '1/secret' },
      kind: 'incremental',
      job: job(),
      ensureLease: lease,
    })

    expect(calls.some((path) => path.endsWith('/crm.stagehistory.list.json'))).toBe(true)
    expect(state.connection().config?.['bitrixStageHistoryBackfilledAt']).toBe(
      '2026-10-30T10:00:01.000Z',
    )
    expect(state.connection().config?.['bitrixPipelineCatalogFetchedAt']).toBe(
      '2026-10-30T10:00:01.000Z',
    )
    expect(state.record().attributes.funnelStage).toMatchObject({
      pipelineId: 'default',
      stageId: 'NEW',
      pipelineName: 'Общая',
      stageName: 'Новая',
      order: 10,
    })
    expect(state.record().attributes.stageHistory).toEqual([
      {
        pipelineId: 'default',
        stageId: 'NEW',
        observedAt: '2026-09-01T06:00:00.000Z',
        evidence: 'provider',
        pipelineName: 'Общая',
        stageName: 'Новая',
        order: 10,
      },
      {
        pipelineId: 'default',
        stageId: 'WON',
        observedAt: '2026-10-24T06:00:00.000Z',
        evidence: 'provider',
        pipelineName: 'Общая',
        stageName: 'Успех',
        order: 20,
      },
    ])
  })

  it('does not rescan native history or a fresh catalog on ordinary incremental sync', async () => {
    const calls: string[] = []
    const state = repo(
      connection('2026-10-01T00:00:00.000Z', '2026-10-30T09:00:00.000Z'),
      record(),
    )
    const hook = createFunnelEnrichmentHook({ restTransport: providerTransport(calls) })
    await hook({
      repo: state.value,
      connection: state.connection(),
      credentials: { token: '1/secret' },
      kind: 'incremental',
      job: job(),
      ensureLease: lease,
    })
    expect(calls.some((path) => path.endsWith('/crm.stagehistory.list.json'))).toBe(false)
    expect(calls.some((path) => path.endsWith('/crm.category.list.json'))).toBe(false)
  })

  it('refreshes an expired catalog during an ordinary incremental sync', async () => {
    const calls: string[] = []
    const state = repo(
      connection('2026-10-01T00:00:00.000Z', '2026-10-28T09:00:00.000Z'),
      record(),
    )
    const hook = createFunnelEnrichmentHook({ restTransport: providerTransport(calls) })
    await hook({
      repo: state.value,
      connection: state.connection(),
      credentials: { token: '1/secret' },
      kind: 'incremental',
      job: job(),
      ensureLease: lease,
    })
    expect(calls.some((path) => path.endsWith('/crm.category.list.json'))).toBe(true)
    expect(state.connection().config?.['bitrixPipelineCatalogFetchedAt']).toBe(
      '2026-10-30T10:00:01.000Z',
    )
  })

  it('is fail-soft when optional metadata endpoints are unavailable', async () => {
    const original = record()
    const state = repo(connection(), original)
    const hook = createFunnelEnrichmentHook({
      restTransport: async () => {
        throw new Error('provider metadata unavailable')
      },
    })
    await expect(
      hook({
        repo: state.value,
        connection: state.connection(),
        credentials: { token: '1/secret' },
        kind: 'incremental',
        job: job(),
        ensureLease: lease,
      }),
    ).resolves.toBeUndefined()
    expect(state.record()).toEqual(original)
    expect(state.connection().config?.['bitrixStageHistoryBackfilledAt']).toBeUndefined()
  })
})