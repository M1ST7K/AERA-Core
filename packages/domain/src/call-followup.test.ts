import { describe, expect, it } from 'vitest'
import {
  CALL_FOLLOWUP_LIMITS,
  clampHours,
  findCallsWithoutDeal,
  maskPhone,
  normalizePhone,
  type FollowupCall,
} from './call-followup'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()
const inbound = (phoneKey: string | null, h: number, outcome = 'answered'): FollowupCall => ({
  id: `call_${phoneKey}_${h}`,
  phoneKey,
  direction: 'inbound',
  outcome,
  occurredAt: hoursAgo(h),
})

describe('normalizePhone', () => {
  it('brings Russian forms to one key', () => {
    expect(normalizePhone('+7 (912) 345-67-89')).toBe('79123456789')
    expect(normalizePhone('8 912 345 67 89')).toBe('79123456789')
    expect(normalizePhone('9123456789')).toBe('79123456789')
    expect(normalizePhone('+44 20 7946 0958')).toBe('442079460958')
  })

  it('rejects short, empty and non-text values', () => {
    expect(normalizePhone('112')).toBeNull()
    expect(normalizePhone('')).toBeNull()
    expect(normalizePhone(null)).toBeNull()
    expect(normalizePhone({})).toBeNull()
    expect(normalizePhone('1'.repeat(16))).toBeNull()
  })
})

describe('maskPhone', () => {
  it('keeps the code and the last two digits', () => {
    expect(maskPhone('79123456789')).toBe('+7 912 ***-**-89')
    expect(maskPhone('442079460958')).toBe('+44 207 ***-**-58')
  })
})

describe('clampHours', () => {
  it('defaults and clamps', () => {
    expect(clampHours(undefined)).toBe(24)
    expect(clampHours(1.5)).toBe(24)
    expect(clampHours(0)).toBe(CALL_FOLLOWUP_LIMITS.minHours)
    expect(clampHours(1000)).toBe(CALL_FOLLOWUP_LIMITS.maxHours)
  })
})

describe('findCallsWithoutDeal', () => {
  const contact = { type: 'contact' as const, id: 'ct_1', phoneKey: '79123456789' }

  it('reports an inbound number with no deal after the hours, grouping repeat calls', () => {
    const items = findCallsWithoutDeal({
      calls: [inbound('79123456789', 30, 'missed'), inbound('79123456789', 26)],
      parties: [],
      deals: [],
      now: NOW,
    })
    expect(items).toEqual([
      {
        phoneKey: '79123456789',
        masked: '+7 912 ***-**-89',
        calls: 2,
        missed: 1,
        firstAt: hoursAgo(30),
        lastAt: hoursAgo(26),
        party: null,
      },
    ])
  })

  it('waits until the first call has had the full hours', () => {
    expect(
      findCallsWithoutDeal({
        calls: [inbound('79123456789', 10)],
        parties: [],
        deals: [],
        now: NOW,
      }),
    ).toEqual([])
    expect(
      findCallsWithoutDeal({
        calls: [inbound('79123456789', 10)],
        parties: [],
        deals: [],
        now: NOW,
        hours: 6,
      }),
    ).toHaveLength(1)
  })

  it('treats a deal of the matching contact in the window as handled', () => {
    const deal = (createdHoursAgo: number) => ({
      id: 'deal_1',
      createdAt: hoursAgo(createdHoursAgo),
      parties: [{ type: 'contact' as const, id: 'ct_1' }],
    })
    const calls = [inbound('79123456789', 30)]
    // Created 2 h after the call: handled.
    expect(
      findCallsWithoutDeal({ calls, parties: [contact], deals: [deal(28)], now: NOW }),
    ).toEqual([])
    // Created after the hours had passed: late, but the number is handled now.
    expect(findCallsWithoutDeal({ calls, parties: [contact], deals: [deal(1)], now: NOW })).toEqual(
      [],
    )
    // Created 10 days before the call: an open client, still handled.
    expect(
      findCallsWithoutDeal({ calls, parties: [contact], deals: [deal(30 + 240)], now: NOW }),
    ).toEqual([])
    // Created long before (older than 30 days): a new request, reported with its contact.
    const old = findCallsWithoutDeal({
      calls,
      parties: [contact],
      deals: [deal(30 + 24 * 40)],
      now: NOW,
    })
    expect(old).toHaveLength(1)
    expect(old[0]!.party).toEqual({ type: 'contact', id: 'ct_1' })
    // A deal of another contact does not count.
    expect(
      findCallsWithoutDeal({
        calls,
        parties: [contact],
        deals: [{ ...deal(28), parties: [{ type: 'contact', id: 'ct_2' }] }],
        now: NOW,
      }),
    ).toHaveLength(1)
  })

  it('skips outbound, unknown, excluded and old calls', () => {
    const items = findCallsWithoutDeal({
      calls: [
        { ...inbound('79123456789', 30), direction: 'outbound' },
        inbound(null, 30),
        inbound('79990001122', 30),
        inbound('79001112233', 24 + CALL_FOLLOWUP_LIMITS.lookbackHours + 1),
        { ...inbound('79005556677', 30), occurredAt: null },
      ],
      parties: [],
      deals: [],
      now: NOW,
      excludedPhones: ['8 999 000-11-22'],
    })
    expect(items).toEqual([])
  })

  it('caps the list and sorts the newest first', () => {
    const calls = Array.from({ length: 60 }, (_, i) =>
      inbound(`7900000${String(i).padStart(4, '0')}`, 30 + i),
    )
    const items = findCallsWithoutDeal({ calls, parties: [], deals: [], now: NOW })
    expect(items).toHaveLength(CALL_FOLLOWUP_LIMITS.maxItems)
    expect(items[0]!.phoneKey).toBe('79000000000')
  })
})
