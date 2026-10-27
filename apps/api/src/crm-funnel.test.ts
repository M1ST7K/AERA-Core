import { describe, expect, it } from 'vitest'
import { MemoryCrmStore } from '@aera/db'
import type { CrmAuditEvent, CrmDeal, CrmPipeline, CrmStage } from '@aera/domain'
import { buildCrmFunnel } from './crm-funnel'

const workspaceId = 'ws_funnel'
const pipeline: CrmPipeline = {
  id: 'pl_sales',
  workspaceId,
  name: 'Sales',
  position: 0,
  isDefault: true,
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const stages: CrmStage[] = [
  stage('stg_new', 'New', 0, 'open'),
  stage('stg_qualified', 'Qualified', 1, 'open'),
  stage('stg_won', 'Won', 2, 'won'),
]

function stage(id: string, name: string, position: number, kind: CrmStage['kind']): CrmStage {
  return {
    id,
    workspaceId,
    pipelineId: pipeline.id,
    name,
    position,
    kind,
    probability: null,
    forecastCategory: kind === 'won' ? 'closed_won' : 'pipeline',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function deal(id: string, stageId: string, amountMinor: number | null = 1000): CrmDeal {
  return {
    id,
    workspaceId,
    objectType: 'deal',
    name: id,
    ownerUserId: null,
    properties: { channel: id.endsWith('x') ? 'organic' : 'ads' },
    tagIds: [],
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    pipelineId: pipeline.id,
    stageId,
    amountMinor,
    currency: 'RUB',
    amountSource: 'manual',
    expectedCloseDate: null,
    stageChangedAt: '2026-10-20T00:00:00.000Z',
    closedAt: stageId === 'stg_won' ? '2026-10-20T00:00:00.000Z' : null,
  }
}

function movement(
  id: string,
  dealId: string,
  at: string,
  from: string,
  to: string,
  options: { providerHistory?: boolean } = {},
): CrmAuditEvent {
  return {
    id,
    workspaceId,
    at,
    actorId: null,
    origin: 'integration',
    correlationId: options.providerHistory ? `provider_history:${id}` : null,
    action: 'stage_changed',
    objectType: 'deal',
    objectId: dealId,
    before: { pipelineId: pipeline.id, stageId: from },
    after: { pipelineId: pipeline.id, stageId: to },
  }
}

async function seeded() {
  const store = new MemoryCrmStore()
  await store.insertPipeline(pipeline, stages, [])
  return store
}

describe('native CRM funnel projection', () => {
  it('keeps the first observed stage as a snapshot and never fabricates a transition', async () => {
    const store = await seeded()
    await store.insertRecord(deal('dl_snapshot', 'stg_new'), [])
    const result = await buildCrmFunnel(store, workspaceId, {
      now: new Date('2026-10-27T12:00:00.000Z'),
      days: 30,
      baseCurrency: 'RUB',
    })

    expect(result.stages.find((item) => item.id === 'stg_new')?.count).toBe(1)
    expect(result.stages.find((item) => item.id === 'stg_qualified')?.conversionFromPrevious).toBeNull()
    expect(result.historyCoverage).toBe(0)
    expect(result.limitations).toContain('OBSERVED_HISTORY_INCOMPLETE')
  })

  it('derives timing only from completed observed intervals and preserves provider-history origin', async () => {
    const store = await seeded()
    await store.insertRecord(deal('dl_history', 'stg_won'), [])
    await store.appendAudit([
      movement('a1', 'dl_history', '2026-10-20T10:00:00.000Z', 'stg_new', 'stg_qualified', { providerHistory: true }),
      movement('a2', 'dl_history', '2026-10-21T10:00:00.000Z', 'stg_qualified', 'stg_won', { providerHistory: true }),
    ])
    const result = await buildCrmFunnel(store, workspaceId, {
      now: new Date('2026-10-27T12:00:00.000Z'),
      days: 30,
      baseCurrency: 'RUB',
    })

    const qualified = result.stages.find((item) => item.id === 'stg_qualified')!
    expect(qualified.averageTimeHours).toBe(24)
    expect(qualified.medianTimeHours).toBe(24)
    expect(qualified.durationSamples).toBe(1)
    expect(result.historyOrigin).toBe('provider_history')
    expect(result.limitations).not.toContain('PROVIDER_HISTORY_UNAVAILABLE')
  })

  it('signals a material conversion drop only after both windows meet the sample floor', async () => {
    const store = await seeded()
    const audits: CrmAuditEvent[] = []
    // Baseline: 9/10 advance to Qualified. Current: 4/10 advance.
    for (let index = 0; index < 20; index += 1) {
      const current = index >= 10
      const id = `dl_${index}`
      const advances = current ? index < 14 : index < 9
      await store.insertRecord(deal(id, advances ? 'stg_qualified' : 'stg_won'), [])
      audits.push(
        movement(
          `a_${index}`,
          id,
          current ? `2026-10-${String(5 + index - 10).padStart(2, '0')}T12:00:00.000Z` : `2026-09-${String(5 + index).padStart(2, '0')}T12:00:00.000Z`,
          'stg_new',
          advances ? 'stg_qualified' : 'stg_won',
        ),
      )
    }
    await store.appendAudit(audits)
    const result = await buildCrmFunnel(store, workspaceId, {
      now: new Date('2026-10-27T12:00:00.000Z'),
      days: 30,
      baseCurrency: 'RUB',
    })

    expect(result.signal?.fromStageId).toBe('stg_new')
    expect(result.signal?.toStageId).toBe('stg_qualified')
    expect(result.signal?.baselineRate).toBe(0.9)
    expect(result.signal?.currentRate).toBe(0.4)
    expect(result.signal?.severity).toBe('critical')
  })
})
