import type {
  RestCrmPipelineCatalog,
  RestFunnelProviderFactory,
} from '@aera/connector-rest'
import { defineCapabilities, type CanonicalRecord, type Connection, type SyncJob } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { createFunnelEnrichmentHook } from './funnel-enrichment'

const CATALOG: RestCrmPipelineCatalog = [
  {
    id: 'default',
    name: 'Общая',
    order: 0,
    stages: [
      { id: 'NEW', name: 'Новая', order: 10 },
      { id: 'WON', name: 'Успех', order: 20, state: 'completed' },
    ],
  },
]

const connection = (marker?: string, catalogFetchedAt?: string): Connection => ({
  id: 'conn-crm',
  workspaceId: 'ws',
  kind: 'business',
  position: 1,
  providerKey: 'rest',
  providerVersion: '1.0.0',
  displayName: 'CRM',
  accountDescriptor: 'crm.example.ru',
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
    template: 'crm-provider',
    baseUrl: 'https://crm.example.ru/rest',
    auth: { kind: 'path_secret' },
    staticHeaders: {},
    resources: [],
    ...(marker ? { funnelStageHistoryBackfilledAt: marker } : {}),
    ...(catalogFetchedAt ? { funnelPipelineCatalogFetchedAt: catalogFetchedAt } : {}),
    ...(catalogFetchedAt ? { pipelineCatalog: CATALOG } : {}),
  },
})

const record = (): CanonicalRecord => ({
  id: 'rec-deal-42',
  workspaceId: 'ws',
  connectionId: 'conn-crm',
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

function providerFactory(calls: string[]): RestFunnelProviderFactory {
  return () => ({
    fetchCatalog: async () => {
      calls.push('catalog')
      return CATALOG
    },
    fetchHistory: async () => {
      calls.push('history')
      return new Map([
        [
          '42',
          [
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
          ],
        ],
      ])
    },
  })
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

describe('post-sync funnel enrichment orchestration', () => {
  it('backfills an existing connection and merges provider history with later observed evidence', async () => {
    const calls: string[] = []
    const state = repo(connection(), record())
    const hook = createFunnelEnrichmentHook({ providerFactory: providerFactory(calls) })
    await hook({
      repo: state.value,
      connection: state.connection(),
      credentials: { token: 'secret' },
      kind: 'incremental',
      job: job(),
      ensureLease: lease,
    })

    expect(calls).toEqual(['catalog', 'history'])
    expect(state.connection().config?.['funnelStageHistoryBackfilledAt']).toBe(
      '2026-10-30T10:00:01.000Z',
    )
    expect(state.connection().config?.['funnelPipelineCatalogFetchedAt']).toBe(
      '2026-10-30T10:00:01.000Z',
    )
    expect(state.record().attributes.funnelStage).toMatchObject({
      pipelineId: 'default',
      stageId: 'NEW',
      pipelineName: 'Общая',
      stageName: 'Новая',
      order: 10,
    })
    expect(state.record().attributes.stageHistory).toHaveLength(2)
    expect(state.record().attributes.stageHistory?.[0]).toMatchObject({
      stageId: 'NEW',
      evidence: 'provider',
    })
  })

  it('does not rescan provider history or a fresh catalog on ordinary incremental sync', async () => {
    const calls: string[] = []
    const state = repo(
      connection('2026-10-01T00:00:00.000Z', '2026-10-30T09:00:00.000Z'),
      record(),
    )
    const hook = createFunnelEnrichmentHook({ providerFactory: providerFactory(calls) })
    await hook({
      repo: state.value,
      connection: state.connection(),
      credentials: { token: 'secret' },
      kind: 'incremental',
      job: job(),
      ensureLease: lease,
    })
    expect(calls).toEqual([])
  })

  it('refreshes an expired catalog during an ordinary incremental sync', async () => {
    const calls: string[] = []
    const state = repo(
      connection('2026-10-01T00:00:00.000Z', '2026-10-28T09:00:00.000Z'),
      record(),
    )
    const hook = createFunnelEnrichmentHook({ providerFactory: providerFactory(calls) })
    await hook({
      repo: state.value,
      connection: state.connection(),
      credentials: { token: 'secret' },
      kind: 'incremental',
      job: job(),
      ensureLease: lease,
    })
    expect(calls).toEqual(['catalog'])
    expect(state.connection().config?.['funnelPipelineCatalogFetchedAt']).toBe(
      '2026-10-30T10:00:01.000Z',
    )
  })

  it('is fail-soft when optional provider metadata is unavailable', async () => {
    const original = record()
    const state = repo(connection(), original)
    const hook = createFunnelEnrichmentHook({
      providerFactory: () => ({
        fetchCatalog: async () => {
          throw new Error('metadata unavailable')
        },
        fetchHistory: async () => {
          throw new Error('history unavailable')
        },
      }),
    })
    await expect(
      hook({
        repo: state.value,
        connection: state.connection(),
        credentials: { token: 'secret' },
        kind: 'incremental',
        job: job(),
        ensureLease: lease,
      }),
    ).resolves.toBeUndefined()
    expect(state.record()).toEqual(original)
    expect(state.connection().config?.['funnelStageHistoryBackfilledAt']).toBeUndefined()
  })
})
