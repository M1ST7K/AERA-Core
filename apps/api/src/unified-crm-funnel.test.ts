import { describe, expect, it } from 'vitest'
import { MemoryCrmStore } from '@aera/db'
import {
  defineCapabilities,
  type CanonicalRecord,
  type Connection,
  type CrmPipeline,
  type CrmStage,
  type MappingProfile,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { buildUnifiedCrmFunnel, crmPipelineSelector } from './unified-crm-funnel'

const workspaceId = 'ws_unified_funnel'

function providerConnection(): Connection {
  return {
    id: 'conn_amo',
    workspaceId,
    kind: 'source',
    position: 0,
    providerKey: 'amocrm',
    providerVersion: '1',
    displayName: 'Sales CRM',
    accountDescriptor: 'example.amocrm.ru',
    category: 'crm',
    capabilities: defineCapabilities({ opportunities: true, outcomes: true, expectedValue: true }),
    config: {
      pipelineCatalog: [
        {
          id: 'sales',
          name: 'Sales',
          order: 0,
          stages: [
            { id: 'new', name: 'New', order: 0, state: 'created' },
            { id: 'qualified', name: 'Qualified', order: 1, state: 'qualified' },
          ],
        },
      ],
    },
    health: {
      status: 'connected',
      lastSyncAt: '2026-10-27T10:00:00.000Z',
      lastWebhookAt: null,
      freshnessSeconds: 0,
      stale: false,
      errorCount: 0,
      lastErrorCode: null,
    },
    createdAt: '2026-10-01T00:00:00.000Z',
  } as Connection
}

function providerRecord(id: string, qualified: boolean): CanonicalRecord {
  const first = {
    pipelineId: 'sales',
    stageId: 'new',
    stageName: 'New',
    order: 0,
    observedAt: '2026-10-20T10:00:00.000Z',
    evidence: 'observed' as const,
  }
  const second = {
    pipelineId: 'sales',
    stageId: 'qualified',
    stageName: 'Qualified',
    order: 1,
    observedAt: '2026-10-20T12:00:00.000Z',
    evidence: 'observed' as const,
  }
  return {
    id,
    workspaceId,
    connectionId: 'conn_amo',
    canonicalType: 'opportunity',
    source: { providerEntityType: 'lead', providerEntityId: id },
    state: qualified ? 'qualified' : 'created',
    nativeStatus: qualified ? 'sales:qualified' : 'sales:new',
    mappingVersion: 1,
    attributes: {
      expectedValue: { amountMinor: 10_000, currency: 'RUB' },
      funnelStage: qualified ? second : first,
      stageHistory: qualified ? [first, second] : [first],
      utm: { source: 'yandex' },
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: ['status', 'amount'],
    occurredAt: '2026-10-01T00:00:00.000Z',
    updatedAt: qualified ? second.observedAt : first.observedAt,
    deleted: false,
    provenance: { provider: 'amocrm', connectorVersion: '1' },
  }
}

function repo(records: CanonicalRecord[]): WorkspaceRepository {
  const mapping: MappingProfile = {
    id: 'map_1',
    workspaceId,
    connectionId: 'conn_amo',
    version: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    createdBy: 'system',
    statusMaps: { opportunity: { 'sales:new': 'created', 'sales:qualified': 'qualified' } },
    requiredFields: [],
  }
  return {
    listConnections: async () => [providerConnection()],
    listRecords: async () => records,
    getMapping: async () => mapping,
  } as unknown as WorkspaceRepository
}

async function nativeStore() {
  const store = new MemoryCrmStore()
  const pipeline: CrmPipeline = {
    id: 'sales',
    workspaceId,
    name: 'Native sales',
    position: 0,
    isDefault: true,
    archivedAt: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  }
  const stage: CrmStage = {
    id: 'native_new',
    workspaceId,
    pipelineId: pipeline.id,
    name: 'New',
    position: 0,
    kind: 'open',
    probability: null,
    forecastCategory: 'pipeline',
    createdAt: pipeline.createdAt,
    updatedAt: pipeline.updatedAt,
  }
  await store.insertPipeline(pipeline, [stage], [])
  return store
}

describe('buildUnifiedCrmFunnel', () => {
  it('keeps provider and native pipeline selectors collision-free and prefers real provider evidence', async () => {
    const store = await nativeStore()
    const result = await buildUnifiedCrmFunnel(store, repo([providerRecord('r1', false)]), workspaceId, {
      now: new Date('2026-10-27T12:00:00.000Z'),
      days: 30,
      baseCurrency: 'RUB',
    })

    expect(result.pipelineId).toBe('provider:conn_amo:sales')
    expect(result.pipelines.map((pipeline) => pipeline.id)).toEqual([
      'provider:conn_amo:sales',
      'native:sales',
    ])
    expect(result.stages[0]).toMatchObject({ id: 'new', count: 1, conversionFromPrevious: null })
    expect(result.historyCoverage).toBe(0)
    expect(result.limitations).toContain('OBSERVED_HISTORY_INCOMPLETE')
  })

  it('uses only observed transitions for conversion and completed timing', async () => {
    const store = await nativeStore()
    const records = [providerRecord('r1', true), providerRecord('r2', false)]
    const result = await buildUnifiedCrmFunnel(store, repo(records), workspaceId, {
      now: new Date('2026-10-27T12:00:00.000Z'),
      days: 30,
      baseCurrency: 'RUB',
      pipelineId: crmPipelineSelector('provider', 'conn_amo', 'sales'),
    })

    const qualified = result.stages.find((stage) => stage.id === 'qualified')!
    expect(qualified.conversionFromPrevious).toBe(1)
    expect(qualified.conversionSample).toBe(1)
    const first = result.stages.find((stage) => stage.id === 'new')!
    expect(first.averageTimeHours).toBe(2)
    expect(first.durationSamples).toBe(1)
    expect(result.historyOrigin).toBe('sync_observation')
    expect(result.limitations).toContain('PROVIDER_HISTORY_UNAVAILABLE')
  })
})
