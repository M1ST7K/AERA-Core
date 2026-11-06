import type { CrmAuditEvent, CrmDeal, CrmPipeline, CrmStage } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { forecastNativeDeals } from './deal-forecast-native'

const NOW = new Date('2026-10-31T12:00:00.000Z')
/** Younger than the 14-day won cycle, so the age penalty stays out of the authority checks. */
const RECENT = '2026-10-28T00:00:00.000Z'
const WORKSPACE = 'ws_forecast'

const pipeline: CrmPipeline = {
  id: 'pl_sales',
  workspaceId: WORKSPACE,
  name: 'Продажи',
  position: 0,
  isDefault: true,
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const openStage = (overrides: Partial<CrmStage> = {}): CrmStage => ({
  id: 'stg_open',
  workspaceId: WORKSPACE,
  pipelineId: pipeline.id,
  name: 'Переговоры',
  position: 1,
  kind: 'open',
  probability: 90,
  forecastCategory: 'best_case',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

const wonStage: CrmStage = {
  ...openStage(),
  id: 'stg_won',
  name: 'Успешно',
  position: 2,
  kind: 'won',
  probability: 100,
  forecastCategory: 'closed_won',
}

const lostStage: CrmStage = {
  ...openStage(),
  id: 'stg_lost',
  name: 'Проиграно',
  position: 3,
  kind: 'lost',
  probability: 0,
  forecastCategory: 'closed_lost',
}

function deal(id: string, stageId: string, overrides: Partial<CrmDeal> = {}): CrmDeal {
  return {
    objectType: 'deal',
    id,
    workspaceId: WORKSPACE,
    name: `Сделка ${id}`,
    pipelineId: pipeline.id,
    stageId,
    amountMinor: 100_000,
    currency: 'RUB',
    amountSource: 'manual',
    expectedCloseDate: null,
    stageChangedAt: '2026-10-01T00:00:00.000Z',
    closedAt: stageId === openStage().id ? null : '2026-10-15T00:00:00.000Z',
    ownerUserId: 'owner',
    properties: {},
    tagIds: [],
    version: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-15T00:00:00.000Z',
    createdBy: 'owner',
    updatedBy: 'owner',
    deletedAt: null,
    ...overrides,
  }
}

function closedDeals(won: number, lost: number): CrmDeal[] {
  return [
    ...Array.from({ length: won }, (_, index) => deal(`won_${index}`, wonStage.id)),
    ...Array.from({ length: lost }, (_, index) => deal(`lost_${index}`, lostStage.id)),
  ]
}

const input = (deals: CrmDeal[], stages: CrmStage[], audits: CrmAuditEvent[] = []) => ({
  deals,
  stages,
  pipelines: [pipeline],
  audits,
  baseCurrency: 'RUB',
  now: NOW,
})

describe('native AERA CRM deal forecast authority', () => {
  it('keeps the owner-defined stage category even when history would classify it differently', () => {
    const current = deal('open_1', openStage().id, { createdAt: RECENT })
    const forecast = forecastNativeDeals(
      input([current, ...closedDeals(10, 0)], [openStage(), wonStage, lostStage]),
    )
    const item = forecast.items.find((row) => row.recordId === current.id)!

    expect(item.category).toBe('best_case')
    expect(item.categorySource).toBe('crm_stage')
    expect(item.probability).toBe(0.9)
    expect(item.probabilitySource).toBe('crm_stage')
    expect(item.factors[0]).toEqual({
      code: 'crm_stage_probability',
      multiplier: null,
      probability: 0.9,
      configuredPercent: 90,
    })
  })

  it('uses pipeline history only as a probability fallback, never as category authority', () => {
    const stage = openStage({ probability: null, forecastCategory: 'commit' })
    const current = deal('open_2', stage.id, { createdAt: RECENT })
    const forecast = forecastNativeDeals(
      input([current, ...closedDeals(5, 5)], [stage, wonStage, lostStage]),
    )
    const item = forecast.items.find((row) => row.recordId === current.id)!

    expect(item.category).toBe('commit')
    expect(item.categorySource).toBe('crm_stage')
    expect(item.probabilitySource).toBe('native_pipeline_history')
    expect(item.probability).toBe(0.5)
    expect(item.factors[0]).toMatchObject({
      code: 'pipeline_win_rate',
      closed: 10,
      won: 5,
      rate: 0.5,
    })
  })

  it('uses the CRM stage-change audit as an explainable moved-back adjustment', () => {
    const early = openStage({
      id: 'stg_early',
      name: 'Квалификация',
      position: 0,
      probability: 50,
      forecastCategory: 'pipeline',
    })
    const late = openStage({
      id: 'stg_late',
      name: 'Предложение',
      position: 1,
      probability: 70,
      forecastCategory: 'best_case',
    })
    const current = deal('open_3', early.id)
    const audit: CrmAuditEvent = {
      id: 'cae_move_back',
      workspaceId: WORKSPACE,
      at: '2026-10-20T00:00:00.000Z',
      actorId: 'owner',
      origin: 'user',
      correlationId: null,
      action: 'stage_changed',
      objectType: 'deal',
      objectId: current.id,
      before: { pipelineId: pipeline.id, stageId: late.id },
      after: { pipelineId: pipeline.id, stageId: early.id },
    }
    const forecast = forecastNativeDeals(input([current], [early, late], [audit]))
    const item = forecast.items[0]!

    expect(item.probability).toBe(0.4)
    expect(item.factors).toContainEqual({ code: 'moved_back', multiplier: 0.8 })
  })

  it('fails open-category mismatch visibly instead of inventing a business category', () => {
    const invalid = openStage({ forecastCategory: 'closed_won' })
    const forecast = forecastNativeDeals(input([deal('open_4', invalid.id)], [invalid]))

    expect(forecast.items[0]?.category).toBeNull()
    expect(forecast.totals.withoutCategory).toBe(1)
    expect(forecast.limitations.has('NATIVE_STAGE_CATEGORY_INVALID')).toBe(true)
  })
})
