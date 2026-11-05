import { describe, expect, it } from 'vitest'
import type { CanonicalRecord } from './records'
import {
  DEFAULT_STALE_DEAL_POLICY,
  inQuietHours,
  findStaleDeals,
  parseStaleDealPolicy,
  staleDealThreshold,
  type StaleDealPolicy,
} from './stale-deals'

const NOW = new Date('2026-11-05T12:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()

function deal(
  id: string,
  patch: Partial<CanonicalRecord> & { attributes?: CanonicalRecord['attributes'] } = {},
): CanonicalRecord {
  return {
    id,
    workspaceId: 'w1',
    connectionId: 'c1',
    canonicalType: 'opportunity',
    source: { providerEntityType: 'lead', providerEntityId: id },
    state: 'qualified',
    mappingVersion: 1,
    attributes: {
      displayLabel: `Deal ${id}`,
      expectedValue: { amountMinor: 500_000, currency: 'RUB' },
      funnelStage: {
        pipelineId: 'p1',
        stageId: 's1',
        observedAt: daysAgo(20),
        stageName: 'Переговоры',
      },
    },
    relations: { staff: { providerEntityType: 'user', providerEntityId: 'u7' } },
    identifiers: [],
    crossReferences: [],
    presentFields: ['status', 'price'],
    occurredAt: daysAgo(40),
    updatedAt: daysAgo(0),
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
    ...patch,
  }
}

const scan = (records: CanonicalRecord[], policy: StaleDealPolicy = DEFAULT_STALE_DEAL_POLICY) =>
  findStaleDeals({
    records,
    policy,
    now: NOW,
    requiredFields: () => [
      {
        providerEntityType: 'lead',
        canonicalType: 'opportunity',
        fields: ['status', 'responsible_user_id'],
      },
    ],
  })

describe('stale deals', () => {
  it('flags an open deal idle past the threshold even when a sync touched it today', () => {
    const { deals } = scan([deal('d1')])
    expect(deals).toHaveLength(1)
    expect(deals[0]).toMatchObject({
      idleDays: 20,
      thresholdDays: 14,
      evidence: 'observed',
      ownerId: 'u7',
      expectedValueMinor: 500_000,
      missingFields: ['responsible_user_id'],
    })
  })

  it('uses the provider transition into the current stage, not an older stage', () => {
    const record = deal('d1', {
      attributes: {
        funnelStage: { pipelineId: 'p1', stageId: 's2', observedAt: daysAgo(1) },
        stageHistory: [
          { pipelineId: 'p1', stageId: 's1', observedAt: daysAgo(30), evidence: 'provider' },
          { pipelineId: 'p1', stageId: 's2', observedAt: daysAgo(10), evidence: 'provider' },
        ],
      },
    })
    expect(scan([record]).deals).toHaveLength(0)
    const older = scan([record], { ...DEFAULT_STALE_DEAL_POLICY, defaultDays: 7 }).deals[0]
    expect(older).toMatchObject({ idleDays: 10, evidence: 'provider' })
  })

  it('never flags closed, lost, deleted or stageless deals, and counts what it could not check', () => {
    const result = scan([
      deal('won', { state: 'completed' }),
      deal('lost', { state: 'lost' }),
      deal('gone', { deleted: true }),
      deal('nostage', { attributes: {} }),
    ])
    expect(result.deals).toHaveLength(0)
    expect(result.withoutStage).toBe(1)
  })

  it('a paused stage (days null) is exempt; stage rules beat pipeline rules beat the default', () => {
    const policy: StaleDealPolicy = {
      ...DEFAULT_STALE_DEAL_POLICY,
      rules: [
        { pipelineId: 'p1', stageId: null, days: 30 },
        { pipelineId: 'p1', stageId: 'paused', days: null },
        { pipelineId: 'p1', stageId: 's1', days: 5 },
      ],
    }
    expect(staleDealThreshold(policy, 'p1', 's1')).toBe(5)
    expect(staleDealThreshold(policy, 'p1', 'other')).toBe(30)
    expect(staleDealThreshold(policy, 'p2', 'x')).toBe(14)
    const paused = deal('d2', {
      attributes: { funnelStage: { pipelineId: 'p1', stageId: 'paused', observedAt: daysAgo(90) } },
    })
    const result = scan([paused], policy)
    expect(result.deals).toHaveLength(0)
    expect(result.exempt).toBe(1)
  })

  it('unknown expected value stays null', () => {
    const record = deal('d3')
    delete record.attributes.expectedValue
    expect(scan([record]).deals[0]?.expectedValueMinor).toBeNull()
  })
})

describe('stale deal policy', () => {
  it('accepts a valid policy and rejects bad days, duplicates and fields', () => {
    expect(
      parseStaleDealPolicy({
        defaultDays: 10,
        rules: [{ pipelineId: 'p1', stageId: 's1', days: null }],
        keyFields: ['price'],
      }),
    ).toEqual({
      policy: {
        version: 1,
        defaultDays: 10,
        rules: [{ pipelineId: 'p1', stageId: 's1', days: null }],
        keyFields: ['price'],
        recipients: [],
        quietHours: { startHour: 21, endHour: 9 },
      },
    })
    expect(parseStaleDealPolicy({ defaultDays: 0 })).toEqual({ error: 'defaultDays' })
    expect(parseStaleDealPolicy({ defaultDays: 1.5 })).toEqual({ error: 'defaultDays' })
    expect(
      parseStaleDealPolicy({
        rules: [
          { pipelineId: 'p', days: 3 },
          { pipelineId: 'p', stageId: null, days: 4 },
        ],
      }),
    ).toEqual({ error: 'rules' })
    expect(parseStaleDealPolicy({ keyFields: ['bad field'] })).toEqual({ error: 'keyFields' })
  })
})

describe('stale deal delivery settings', () => {
  it('recipients are opt-in and quiet hours may cross midnight', () => {
    expect(DEFAULT_STALE_DEAL_POLICY.recipients).toEqual([])
    const parsed = parseStaleDealPolicy({ recipients: ['user_rop', 'user_rop'], quietHours: null })
    expect(parsed).toMatchObject({ policy: { recipients: ['user_rop'], quietHours: null } })
    expect(parseStaleDealPolicy({ quietHours: { startHour: 9, endHour: 9 } })).toEqual({
      error: 'quietHours',
    })
    expect(parseStaleDealPolicy({ recipients: ['bad id'] })).toEqual({ error: 'recipients' })
    const night = { startHour: 21, endHour: 9 }
    expect([20, 21, 3, 8, 9].map((hour) => inQuietHours(night, hour))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ])
    expect([12, 13, 14].map((hour) => inQuietHours({ startHour: 13, endHour: 14 }, hour))).toEqual([
      false,
      true,
      false,
    ])
  })
})
