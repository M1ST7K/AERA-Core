import {
  MVP_ENTITLEMENTS,
  defineCapabilities,
  type CanonicalRecord,
  type Connection,
  type ConnectorCapabilities,
  type Workspace,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { crmFunnelWorkspace, selectHomeKpis } from './index'

function conn(
  id: string,
  capabilities: ConnectorCapabilities,
  kind: Connection['kind'] = 'business',
): Connection {
  return {
    id,
    workspaceId: 'ws',
    kind,
    position: 1,
    providerKey: 'p',
    providerVersion: '1',
    displayName: id,
    accountDescriptor: id,
    category: 'other',
    capabilities,
    health: { status: 'healthy', errorCount: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

const crm = defineCapabilities({ leads: true, opportunities: true, expectedValue: true })
const commerce = defineCapabilities({ orders: true, payments: true, verifiedRevenue: true })
const tracking = defineCapabilities({ webSessions: true })

describe('selectHomeKpis', () => {
  it('pipeline-only source never shows verified revenue', () => {
    const kpis = selectHomeKpis([conn('a', crm)])
    expect(kpis).not.toContain('verified_paid_revenue')
    expect(kpis[0]).toBe('expected_revenue')
    expect(kpis.length).toBeLessThanOrEqual(4)
  })

  it('payments source leads with verified revenue', () => {
    expect(selectHomeKpis([conn('a', crm), conn('b', commerce)])[0]).toBe('verified_paid_revenue')
  })

  it('tracking adds attribution coverage', () => {
    const kpis = selectHomeKpis([
      conn('a', crm),
      conn('b', commerce),
      conn('t', tracking, 'auxiliary'),
    ])
    expect(kpis).toEqual([
      'verified_paid_revenue',
      'completed_outcomes',
      'lead_to_completed_rate',
      'revenue_attribution_coverage',
    ])
  })

  it('no sources gives no KPIs rather than zeros', () => {
    expect(selectHomeKpis([])).toEqual([])
  })
})

function funnelRecord(index: number, stage2: boolean): CanonicalRecord {
  const history = stage2
    ? [
        {
          pipelineId: 'pipe_1',
          stageId: 'new',
          stageName: 'New',
          order: 0,
          observedAt: '2026-10-01T10:00:00.000Z',
          evidence: 'observed' as const,
        },
        {
          pipelineId: 'pipe_1',
          stageId: 'qualified',
          stageName: 'Qualified',
          order: 1,
          observedAt: `2026-10-01T${index % 2 === 0 ? '11' : '12'}:00:00.000Z`,
          evidence: 'observed' as const,
        },
      ]
    : [
        {
          pipelineId: 'pipe_1',
          stageId: 'new',
          stageName: 'New',
          order: 0,
          observedAt: '2026-10-01T10:00:00.000Z',
          evidence: 'observed' as const,
        },
      ]
  const current = history.at(-1)!
  return {
    id: `rec_${index}`,
    workspaceId: 'ws',
    connectionId: 'crm',
    canonicalType: 'opportunity',
    source: { providerEntityType: 'lead', providerEntityId: String(index) },
    state: stage2 ? 'qualified' : 'created',
    nativeStatus: stage2 ? 'pipe_1:qualified' : 'pipe_1:new',
    mappingVersion: 1,
    attributes: {
      expectedValue: { amountMinor: 100_00, currency: 'RUB' },
      funnelStage: current,
      stageHistory: history,
      ...(index < 3 ? { utm: { source: 'yandex' } } : {}),
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: ['status', 'amount'],
    occurredAt: '2026-09-20T00:00:00.000Z',
    updatedAt: current.observedAt,
    deleted: false,
    provenance: { provider: 'amocrm', connectorVersion: '1' },
  }
}

describe('crmFunnelWorkspace', () => {
  it('uses canonical observed transitions for conversion, timing, channels and stage-drop evidence', async () => {
    const workspace: Workspace = {
      id: 'ws',
      name: 'Test',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    }
    const connection: Connection = {
      ...conn('crm', crm),
      providerKey: 'amocrm',
      category: 'crm',
      displayName: 'Sales CRM',
      config: {
        pipelineCatalog: [
          {
            id: 'pipe_1',
            name: 'Sales',
            order: 0,
            stages: [
              { id: 'new', name: 'New', order: 0, state: 'created' },
              { id: 'qualified', name: 'Qualified', order: 1, state: 'qualified' },
            ],
          },
        ],
      },
    }
    const records = Array.from({ length: 10 }, (_, index) => funnelRecord(index, index < 4))
    const repo = {
      getWorkspace: async () => workspace,
      listConnections: async () => [connection],
      listRecords: async () => records,
    } as unknown as WorkspaceRepository

    const result = await crmFunnelWorkspace(repo, { now: new Date('2026-10-10T12:00:00.000Z') })
    expect(result.historyMode).toBe('observed')
    expect(result.limitations).toContain('OBSERVED_HISTORY_ONLY')
    expect(result.limitations).not.toContain('STAGE_ORDER_UNAVAILABLE')
    expect(result.pipelines).toHaveLength(1)
    expect(result.pipelines[0]).toMatchObject({
      connectionId: 'crm',
      pipelineId: 'pipe_1',
      name: 'Sales',
      channels: [{ key: 'yandex', currentCount: 3, currentValueMinor: 30000 }],
    })
    expect(result.pipelines[0]!.stages).toEqual([
      expect.objectContaining({
        stageId: 'new',
        currentCount: 6,
        reachedCount: 10,
        conversionFromPrevious: null,
        averageTimeSeconds: 5400,
        medianTimeSeconds: 5400,
      }),
      expect.objectContaining({
        stageId: 'qualified',
        currentCount: 4,
        reachedCount: 4,
        conversionFromPrevious: 40,
      }),
    ])
    expect(result.signals).toEqual([
      {
        type: 'STAGE_DROP',
        connectionId: 'crm',
        pipelineId: 'pipe_1',
        fromStageId: 'new',
        toStageId: 'qualified',
        fromReached: 10,
        toReached: 4,
        conversionPercent: 40,
      },
    ])
  })

  it('does not invent stage order or channel attribution when provider evidence is absent', async () => {
    const workspace: Workspace = {
      id: 'ws',
      name: 'Test',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'en',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    }
    const connection: Connection = { ...conn('crm', crm), providerKey: 'bitrix24', category: 'crm' }
    const record = funnelRecord(99, false)
    record.attributes.funnelStage = {
      pipelineId: '12',
      stageId: 'NEW',
      observedAt: '2026-10-01T10:00:00.000Z',
    }
    record.attributes.stageHistory = [{ ...record.attributes.funnelStage, evidence: 'observed' }]
    delete record.attributes.utm
    const repo = {
      getWorkspace: async () => workspace,
      listConnections: async () => [connection],
      listRecords: async () => [record],
    } as unknown as WorkspaceRepository
    const result = await crmFunnelWorkspace(repo, { now: new Date('2026-10-10T12:00:00.000Z') })
    expect(result.limitations).toEqual(
      expect.arrayContaining(['STAGE_ORDER_UNAVAILABLE', 'CHANNEL_ATTRIBUTION_UNAVAILABLE']),
    )
    expect(result.signals).toEqual([])
    expect(result.pipelines[0]!.stages[0]).toMatchObject({ order: null, name: 'NEW' })
  })
})
