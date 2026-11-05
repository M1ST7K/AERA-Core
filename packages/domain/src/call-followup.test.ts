import { describe, expect, it } from 'vitest'
import { estimateCallLoss, findCallsWithoutDeal, normalizePhone } from './call-followup'
import type { MetricResult } from './metrics'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
const hash = (phone: string) => `h:${phone}`

describe('call follow-up rules', () => {
  it('normalizes Russian numbers and rejects short service numbers', () => {
    expect(normalizePhone('+7 (912) 345-67-89')).toBe('79123456789')
    expect(normalizePhone('8 912 345 67 89')).toBe('79123456789')
    expect(normalizePhone('9123456789')).toBe('79123456789')
    expect(normalizePhone('12345')).toBeNull()
  })

  it('groups repeated inbound calls and waits the full deadline', () => {
    const items = findCallsWithoutDeal({
      now: NOW,
      calls: [
        {
          id: 'c1',
          phoneKey: '79123456789',
          direction: 'inbound',
          outcome: 'missed',
          occurredAt: ago(30),
        },
        {
          id: 'c2',
          phoneKey: '79123456789',
          direction: 'inbound',
          outcome: 'answered',
          occurredAt: ago(28),
        },
        {
          id: 'c3',
          phoneKey: '79990000000',
          direction: 'inbound',
          outcome: 'answered',
          occurredAt: ago(4),
        },
        {
          id: 'c4',
          phoneKey: '78880000000',
          direction: 'outbound',
          outcome: 'answered',
          occurredAt: ago(50),
        },
      ],
      activities: [],
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ phoneKey: '79123456789', calls: 2, missed: 1 })
  })

  it('treats either a lead hash or a native deal phone as handled', () => {
    const calls = [
      {
        id: 'lead-call',
        phoneKey: '79123456789',
        direction: 'inbound',
        outcome: 'answered',
        occurredAt: ago(48),
      },
      {
        id: 'deal-call',
        phoneKey: '79991234567',
        direction: 'inbound',
        outcome: 'answered',
        occurredAt: ago(48),
      },
      {
        id: 'lost-call',
        phoneKey: '78881234567',
        direction: 'inbound',
        outcome: 'answered',
        occurredAt: ago(48),
      },
    ]
    const items = findCallsWithoutDeal({
      now: NOW,
      calls,
      phoneHash: hash,
      activities: [
        { id: 'lead-1', kind: 'lead', createdAt: ago(40), phoneHash: hash('79123456789') },
        { id: 'deal-1', kind: 'deal', createdAt: ago(40), phoneKey: '79991234567' },
      ],
    })
    expect(items.map((item) => item.phoneKey)).toEqual(['78881234567'])
  })

  it('accepts a deal that existed before the call within the activity window', () => {
    const items = findCallsWithoutDeal({
      now: NOW,
      calls: [
        {
          id: 'c1',
          phoneKey: '79123456789',
          direction: 'inbound',
          outcome: 'answered',
          occurredAt: ago(48),
        },
      ],
      activities: [{ id: 'deal', kind: 'deal', createdAt: ago(24 * 10), phoneKey: '79123456789' }],
    })
    expect(items).toEqual([])
  })
})

describe('potential loss from calls without a CRM record', () => {
  const metric = (value: number | null, extra: Partial<MetricResult> = {}): MetricResult => ({
    key: 'm',
    unit: 'ratio',
    value,
    trust: 'DERIVED',
    availability: value === null ? 'unavailable' : 'available',
    provenance: [
      {
        connectionId: 'conn_crm',
        capability: 'leads',
        sourceEntity: 'lead',
        role: 'authoritative',
      },
    ],
    calculatedAt: NOW.toISOString(),
    dataFreshnessSeconds: 60,
    calculationVersion: 1,
    ...extra,
  })
  const basis = { from: ago(90 * 24), to: NOW.toISOString(), days: 90 }
  const input = {
    items: [{ qualified: true }, { qualified: true }, { qualified: false }],
    conversion: metric(0.25),
    averagePaidCheck: metric(4_000_000, { unit: 'money' }),
    intents: 80,
    completed: 20,
    currency: 'RUB',
    basis,
  }

  it('multiplies qualified callers by observed conversion and average paid check', () => {
    const loss = estimateCallLoss(input)
    // 2 qualified × 0.25 × 40 000 ₽ = 20 000 ₽
    expect(loss).toMatchObject({
      valueMinor: 2_000_000,
      availability: 'available',
      trust: 'DERIVED',
      qualifiedEnquiries: 2,
      conversion: { rate: 0.25, completed: 20, intents: 80 },
      averagePaidCheckMinor: 4_000_000,
      currency: 'RUB',
    })
    expect(loss.sources).toEqual([
      {
        connectionId: 'conn_crm',
        capability: 'leads',
        sourceEntity: 'lead',
        role: 'authoritative',
      },
    ])
  })

  it('is unavailable, not 0, when an input is missing or the sample is thin', () => {
    expect(estimateCallLoss({ ...input, conversion: metric(null) })).toMatchObject({
      valueMinor: null,
      unavailableReason: 'CONVERSION_UNAVAILABLE',
      trust: 'UNAVAILABLE',
    })
    expect(estimateCallLoss({ ...input, averagePaidCheck: metric(null) }).unavailableReason).toBe(
      'AVERAGE_CHECK_UNAVAILABLE',
    )
    expect(estimateCallLoss({ ...input, completed: 2 }).unavailableReason).toBe(
      'INSUFFICIENT_HISTORY',
    )
    expect(estimateCallLoss({ ...input, items: [{ qualified: false }] }).unavailableReason).toBe(
      'NO_QUALIFIED_ENQUIRIES',
    )
  })

  it('marks the estimate DEGRADED when an input is degraded', () => {
    const loss = estimateCallLoss({
      ...input,
      conversion: metric(0.25, { availability: 'degraded', trust: 'DEGRADED' }),
    })
    expect(loss.trust).toBe('DEGRADED')
    expect(loss.valueMinor).toBe(2_000_000)
  })

  it('does not count short answered calls as enquiries', () => {
    const items = findCallsWithoutDeal({
      now: NOW,
      activities: [],
      calls: [
        {
          id: 'a',
          phoneKey: '79120000001',
          direction: 'inbound',
          outcome: 'answered',
          occurredAt: ago(30),
          durationSeconds: 5,
        },
        {
          id: 'b',
          phoneKey: '79120000002',
          direction: 'inbound',
          outcome: 'answered',
          occurredAt: ago(30),
          durationSeconds: 60,
        },
        {
          id: 'c',
          phoneKey: '79120000003',
          direction: 'inbound',
          outcome: 'missed',
          occurredAt: ago(30),
          durationSeconds: 0,
        },
      ],
    })
    const byPhone = Object.fromEntries(items.map((item) => [item.phoneKey, item.qualified]))
    expect(byPhone).toEqual({ '79120000001': false, '79120000002': true, '79120000003': true })
  })
})
