import {
  defineCapabilities,
  type CanonicalRecord,
  type Connection,
  type FunnelStageTransition,
  type Workspace,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { crmFunnelWorkspace } from './crm-funnel'

const PERIOD = {
  from: '2026-09-01T00:00:00.000Z',
  to: '2026-10-01T00:00:00.000Z',
}
const COMPARISON = {
  from: '2026-08-01T00:00:00.000Z',
  to: '2026-09-01T00:00:00.000Z',
}
const NOW = new Date('2026-10-01T00:00:00.000Z')

const workspace: Workspace = {
  id: 'ws',
  name: 'Workspace',
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru',
  isDemo: false,
  entitlements: {
    maxBusinessConnections: 3,
    maxUsers: 5,
    maxLocations: 3,
    historyDays: 365,
    aiEnabled: false,
    advancedInsights: false,
    exportEnabled: false,
  },
}

const connection = (withThirdStage = false): Connection => ({
  id: 'conn',
  workspaceId: 'ws',
  kind: 'business',
  position: 1,
  providerKey: 'rest',
  providerVersion: '1',
  displayName: 'CRM',
  accountDescriptor: 'crm',
  category: 'crm',
  capabilities: defineCapabilities({ opportunities: true, expectedValue: true }),
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
  config: {
    pipelineCatalog: [
      {
        id: 'sales',
        name: 'Продажи',
        order: 0,
        stages: [
          { id: 'a', name: 'Новая', order: 0, state: 'created' },
          { id: 'b', name: 'Квалификация', order: 1, state: 'qualified' },
          ...(withThirdStage ? [{ id: 'c', name: 'Финал', order: 2, state: 'completed' }] : []),
        ],
      },
    ],
  },
})

function point(stageId: string, observedAt: string): FunnelStageTransition {
  return { pipelineId: 'sales', stageId, observedAt, evidence: 'provider' }
}

function deal(input: {
  id: string
  enteredAt: string
  reachedAt?: string
  channel?: string | null
  toStage?: string
  history?: FunnelStageTransition[]
}): CanonicalRecord {
  const toStage = input.toStage ?? (input.reachedAt ? 'b' : 'a')
  const history =
    input.history ??
    [
      point('a', input.enteredAt),
      ...(input.reachedAt ? [point(toStage, input.reachedAt)] : []),
    ]
  const current = history.at(-1)!
  return {
    id: input.id,
    workspaceId: 'ws',
    connectionId: 'conn',
    canonicalType: 'opportunity',
    source: { providerEntityType: 'deal', providerEntityId: input.id },
    state: current.stageId === 'a' ? 'created' : current.stageId === 'b' ? 'qualified' : 'completed',
    nativeStatus: current.stageId,
    mappingVersion: 1,
    attributes: {
      funnelStage: {
        pipelineId: current.pipelineId,
        stageId: current.stageId,
        observedAt: current.observedAt,
      },
      stageHistory: history,
      ...(input.channel ? { utm: { source: input.channel } } : {}),
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: ['status'],
    occurredAt: input.enteredAt,
    updatedAt: current.observedAt,
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
  }
}

function repo(records: CanonicalRecord[], thirdStage = false): WorkspaceRepository {
  return {
    getWorkspace: async () => workspace,
    listConnections: async () => [connection(thirdStage)],
    listRecords: async () => records,
  } as unknown as WorkspaceRepository
}

function cohortRecords(baselineReached: number, currentReached: number) {
  const baseline = Array.from({ length: 10 }, (_, index) => {
    const day = String(index + 2).padStart(2, '0')
    return deal({
      id: `baseline-${index}`,
      enteredAt: `2026-08-${day}T10:00:00.000Z`,
      ...(index < baselineReached
        ? { reachedAt: `2026-08-${day}T12:00:00.000Z` }
        : {}),
      channel: 'Yandex',
    })
  })
  const current = Array.from({ length: 10 }, (_, index) => {
    const day = String(index + 2).padStart(2, '0')
    return deal({
      id: `current-${index}`,
      enteredAt: `2026-09-${day}T10:00:00.000Z`,
      ...(index < currentReached
        ? { reachedAt: `2026-09-${day}T12:00:00.000Z` }
        : {}),
      channel: index < 5 ? 'Google' : null,
    })
  })
  return [...baseline, ...current]
}

describe('real CRM funnel corrective projection', () => {
  it('signals a drop against baseline and attributes every reached stage by direct UTM', async () => {
    const projection = await crmFunnelWorkspace(repo(cohortRecords(8, 4)), {
      now: NOW,
      period: PERIOD,
      comparison: COMPARISON,
    })

    expect(projection.historyMode).toBe('observed')
    expect(projection.historyEvidence).toBe('provider_or_observed')
    expect(projection.limitations).not.toContain('OBSERVED_HISTORY_ONLY')
    expect(projection.signals).toEqual([
      {
        type: 'STAGE_DROP',
        connectionId: 'conn',
        pipelineId: 'sales',
        fromStageId: 'a',
        toStageId: 'b',
        fromReached: 10,
        toReached: 4,
        conversionPercent: 40,
        baselineFromReached: 10,
        baselineToReached: 8,
        baselineConversionPercent: 80,
        deltaPercentagePoints: -40,
      },
    ])

    const stages = projection.pipelines[0]!.stages
    expect(stages[0]).toMatchObject({
      stageId: 'a',
      reachedCount: 20,
      attributedReachedCount: 15,
      channels: [
        { key: 'yandex', reachedCount: 10, shareOfAttributedPercent: 66.7 },
        { key: 'google', reachedCount: 5, shareOfAttributedPercent: 33.3 },
      ],
    })
    expect(stages[1]).toMatchObject({
      stageId: 'b',
      reachedCount: 12,
      attributedReachedCount: 12,
      channels: [
        { key: 'yandex', reachedCount: 8, shareOfAttributedPercent: 66.7 },
        { key: 'google', reachedCount: 4, shareOfAttributedPercent: 33.3 },
      ],
    })
    expect(stages.flatMap((stage) => stage.channels.map((row) => row.key))).not.toContain('unknown')
  })

  it('does not emit the old fixed <50% signal when current conversion improved vs baseline', async () => {
    const projection = await crmFunnelWorkspace(repo(cohortRecords(3, 4)), {
      now: NOW,
      period: PERIOD,
      comparison: COMPARISON,
    })
    expect(projection.signals).toEqual([])
  })

  it('keeps a deal in its first-entry cohort when it returns to the same stage later', async () => {
    const rows = cohortRecords(8, 4)
    const reopened = rows.map((record) => {
      if (!record.id.startsWith('baseline-')) return record
      const history = [...(record.attributes.stageHistory ?? []), point('a', '2026-09-20T10:00:00.000Z')]
      return {
        ...record,
        state: 'created' as const,
        nativeStatus: 'a',
        attributes: {
          ...record.attributes,
          funnelStage: {
            pipelineId: 'sales',
            stageId: 'a',
            observedAt: '2026-09-20T10:00:00.000Z',
          },
          stageHistory: history,
        },
        updatedAt: '2026-09-20T10:00:00.000Z',
      }
    })

    const projection = await crmFunnelWorkspace(repo(reopened), {
      now: NOW,
      period: PERIOD,
      comparison: COMPARISON,
    })

    expect(projection.signals[0]).toMatchObject({
      fromReached: 10,
      toReached: 4,
      baselineFromReached: 10,
      baselineToReached: 8,
    })
  })

  it('counts repeated stages once and does not invent a skipped intermediate stage', async () => {
    const repeated = deal({
      id: 'repeated',
      enteredAt: '2026-09-02T10:00:00.000Z',
      channel: 'Yandex',
      history: [
        point('a', '2026-09-02T10:00:00.000Z'),
        point('a', '2026-09-02T11:00:00.000Z'),
        point('b', '2026-09-03T10:00:00.000Z'),
      ],
    })
    const skipped = deal({
      id: 'skipped',
      enteredAt: '2026-09-04T10:00:00.000Z',
      channel: null,
      history: [
        point('a', '2026-09-04T10:00:00.000Z'),
        point('c', '2026-09-05T10:00:00.000Z'),
      ],
    })
    const projection = await crmFunnelWorkspace(repo([repeated, skipped], true), {
      now: NOW,
      period: PERIOD,
      comparison: COMPARISON,
    })
    const stages = projection.pipelines[0]!.stages
    expect(stages.map((stage) => [stage.stageId, stage.reachedCount])).toEqual([
      ['a', 2],
      ['b', 1],
      ['c', 1],
    ])
    expect(stages[0]!.attributedReachedCount).toBe(1)
    expect(stages[0]!.channels).toEqual([
      { key: 'yandex', reachedCount: 1, shareOfAttributedPercent: 100 },
    ])
    expect(projection.signals).toEqual([])
  })
})
