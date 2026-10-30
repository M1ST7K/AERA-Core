import { describe, expect, it } from 'vitest'
import { findCallsWithoutDeal, normalizePhone } from './call-followup'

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
        { id: 'c1', phoneKey: '79123456789', direction: 'inbound', outcome: 'missed', occurredAt: ago(30) },
        { id: 'c2', phoneKey: '79123456789', direction: 'inbound', outcome: 'answered', occurredAt: ago(28) },
        { id: 'c3', phoneKey: '79990000000', direction: 'inbound', outcome: 'answered', occurredAt: ago(4) },
        { id: 'c4', phoneKey: '78880000000', direction: 'outbound', outcome: 'answered', occurredAt: ago(50) },
      ],
      activities: [],
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ phoneKey: '79123456789', calls: 2, missed: 1 })
  })

  it('treats either a lead hash or a native deal phone as handled', () => {
    const calls = [
      { id: 'lead-call', phoneKey: '79123456789', direction: 'inbound', outcome: 'answered', occurredAt: ago(48) },
      { id: 'deal-call', phoneKey: '79991234567', direction: 'inbound', outcome: 'answered', occurredAt: ago(48) },
      { id: 'lost-call', phoneKey: '78881234567', direction: 'inbound', outcome: 'answered', occurredAt: ago(48) },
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
        { id: 'c1', phoneKey: '79123456789', direction: 'inbound', outcome: 'answered', occurredAt: ago(48) },
      ],
      activities: [
        { id: 'deal', kind: 'deal', createdAt: ago(24 * 10), phoneKey: '79123456789' },
      ],
    })
    expect(items).toEqual([])
  })
})
