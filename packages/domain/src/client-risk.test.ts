import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CLIENT_RISK_RULES,
  assessClient,
  clientRiskReasonText,
  parseClientRiskRules,
  resolveClientRiskRules,
  sortClientAssessments,
  type ClientRiskInput,
} from './client-risk'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString()
const daysAhead = (d: number) => daysAgo(-d)
const rules = DEFAULT_CLIENT_RISK_RULES

function client(patch: Partial<ClientRiskInput> = {}): ClientRiskInput {
  return {
    ref: { type: 'company', id: 'co_1' },
    name: 'Ромашка',
    ownerId: 'user_1',
    subscriptions: [],
    invoices: [],
    payments: [],
    breachedTicketIds: [],
    nps: [],
    health: null,
    ...patch,
  }
}
const sub = (patch: Partial<ClientRiskInput['subscriptions'][number]> = {}) => ({
  id: 'sub_1',
  status: 'active' as const,
  interval: 'month' as const,
  startDate: daysAgo(200),
  nextInvoiceDate: daysAhead(10),
  cancelledAt: null,
  ...patch,
})
const pay = (d: number, amountMinor = 10_000, currency = 'RUB') => ({
  kind: 'payment' as const,
  amountMinor,
  currency,
  receivedAt: daysAgo(d),
})

describe('rules', () => {
  it('parses a partial patch over the defaults and turns rules off with null', () => {
    const parsed = parseClientRiskRules({ silenceDays: 30, npsAtMost: null })
    expect(parsed).toEqual({ rules: { ...rules, silenceDays: 30, npsAtMost: null } })
  })

  it('rejects unknown, out-of-range and required-null fields', () => {
    expect(parseClientRiskRules({ foo: 1 })).toEqual({ field: 'foo' })
    expect(parseClientRiskRules({ constructor: 1 })).toEqual({ field: 'constructor' })
    expect(parseClientRiskRules(JSON.parse('{"__proto__": 1}'))).toEqual({ field: '__proto__' })
    expect(parseClientRiskRules({ toString: 1 })).toEqual({ field: 'toString' })
    expect(parseClientRiskRules({ declinePercent: 0 })).toEqual({ field: 'declinePercent' })
    expect(parseClientRiskRules({ silenceDays: 2.5 })).toEqual({ field: 'silenceDays' })
    expect(parseClientRiskRules({ onboardingDays: null })).toEqual({ field: 'onboardingDays' })
    expect(parseClientRiskRules([])).toEqual({ field: 'rules' })
  })

  it('resolves stored rules, ignoring values that no longer fit', () => {
    expect(resolveClientRiskRules(undefined)).toEqual(rules)
    expect(
      resolveClientRiskRules({ overdueDays: 7, renewalDays: 9999, healthBelow: null }),
    ).toEqual({ ...rules, overdueDays: 7, healthBelow: null })
  })
})

describe('assessClient', () => {
  it('is onboarding in the first days, then active', () => {
    const fresh = assessClient(
      client({ subscriptions: [sub({ startDate: daysAgo(5) })] }),
      rules,
      NOW,
    )
    expect(fresh.state).toBe('onboarding')
    const steady = assessClient(
      client({ subscriptions: [sub()], payments: [pay(10), pay(40), pay(100), pay(130)] }),
      rules,
      NOW,
    )
    expect(steady).toMatchObject({ state: 'active', reasons: [], riskKey: null })
  })

  it('is in renewal before a yearly renewal, not for monthly ones', () => {
    const yearly = assessClient(
      client({
        subscriptions: [sub({ interval: 'year', nextInvoiceDate: daysAhead(20) })],
        payments: [pay(10)],
      }),
      rules,
      NOW,
    )
    expect(yearly).toMatchObject({ state: 'renewal', renewalDate: daysAhead(20) })
  })

  it('is declining when payments fall, and at risk when that happens before a renewal', () => {
    const payments = [pay(30, 2_000), pay(120, 10_000)]
    const declining = assessClient(client({ subscriptions: [sub()], payments }), rules, NOW)
    expect(declining).toMatchObject({ state: 'declining', declinePercent: 80 })
    const beforeRenewal = assessClient(
      client({
        subscriptions: [sub({ interval: 'quarter', nextInvoiceDate: daysAhead(15) })],
        payments,
      }),
      rules,
      NOW,
    )
    expect(beforeRenewal.state).toBe('at_risk')
    expect(beforeRenewal.reasons).toEqual([
      { code: 'decline_before_renewal', percent: 80, renewalDate: daysAhead(15) },
    ])
  })

  it('compares the exact decline with the rule and rounds only the shown percentage', () => {
    // 10 000 → 5 050 is a 49.5% fall: below the default 50% rule although it shows as 50%.
    const payments = [pay(30, 5_050), pay(120, 10_000)]
    const result = assessClient(
      client({
        subscriptions: [sub({ interval: 'year', nextInvoiceDate: daysAhead(15) })],
        payments,
      }),
      rules,
      NOW,
    )
    expect(result.declinePercent).toBe(50)
    expect(result.reasons).toEqual([])
    expect(result.state).not.toBe('at_risk')
  })

  it('meets the threshold exactly, without a floating-point shortfall', () => {
    // 10 000 → 8 000 is exactly 20 %; 1 − 0.8 is 19.999…% in floating point.
    const result = assessClient(
      client({ subscriptions: [sub()], payments: [pay(30, 8_000), pay(120, 10_000)] }),
      { ...rules, declinePercent: 20 },
      NOW,
    )
    expect(result).toMatchObject({ state: 'declining', declinePercent: 20 })
  })

  it('counts payment silence from no earlier than the subscription start', () => {
    const result = assessClient(
      client({ subscriptions: [sub({ startDate: daysAgo(1) })], payments: [pay(200)] }),
      rules,
      NOW,
    )
    expect(result.reasons.find((reason) => reason.code === 'no_payments')).toBeUndefined()
  })

  it('does not compare money in different currencies', () => {
    const mixed = assessClient(
      client({ subscriptions: [sub()], payments: [pay(30, 1, 'RUB'), pay(120, 100, 'USD')] }),
      rules,
      NOW,
    )
    expect(mixed).toMatchObject({ paid: null, declinePercent: null, state: 'active' })
  })

  it('ignores a payment in another currency outside the compared windows', () => {
    const payments = [pay(120, 10_000), pay(10, 1_000), pay(365, 500, 'USD')]
    const result = assessClient(client({ subscriptions: [sub()], payments }), rules, NOW)
    expect(result).toMatchObject({ state: 'declining', declinePercent: 90 })
  })

  it('collects every risk reason with its evidence', () => {
    const result = assessClient(
      client({
        subscriptions: [sub()],
        invoices: [
          { id: 'inv_old', status: 'issued', dueDate: daysAgo(20) },
          { id: 'inv_new', status: 'issued', dueDate: daysAgo(3) },
          { id: 'inv_paid', status: 'paid', dueDate: daysAgo(90) },
        ],
        payments: [pay(70)],
        breachedTicketIds: ['t2', 't1'],
        nps: [
          { id: 'n_old', score: 10, respondedAt: daysAgo(20) },
          { id: 'n_new', score: 3, respondedAt: daysAgo(2) },
        ],
        health: 25,
      }),
      rules,
      NOW,
    )
    expect(result.state).toBe('at_risk')
    expect(result.reasons).toEqual([
      { code: 'overdue_invoice', invoiceId: 'inv_old', days: 20 },
      { code: 'no_payments', subscriptionId: 'sub_1', lastPaymentAt: daysAgo(70), days: 70 },
      { code: 'breached_tickets', ticketIds: ['t1', 't2'] },
      { code: 'nps_detractor', responseId: 'n_new', score: 3 },
      { code: 'low_health', score: 25 },
    ])
    expect(result.riskKey).toBe(
      [
        'health',
        'nps:n_new',
        'overdue:inv_old',
        `silence:sub_1:${daysAgo(70)}`,
        'tickets:t1,t2',
      ].join('|'),
    )
  })

  it('keeps the risk key while only the numbers change', () => {
    const input = client({ invoices: [{ id: 'inv_1', status: 'issued', dueDate: daysAgo(20) }] })
    const later = new Date(NOW.getTime() + 5 * 86_400_000)
    expect(assessClient(input, rules, NOW).riskKey).toBe(assessClient(input, rules, later).riskKey)
  })

  it('reports a recent cancellation without an active subscription', () => {
    const result = assessClient(
      client({ subscriptions: [sub({ status: 'cancelled', cancelledAt: daysAgo(3) })] }),
      rules,
      NOW,
    )
    expect(result.reasons).toEqual([
      { code: 'subscription_cancelled', subscriptionId: 'sub_1', cancelledAt: daysAgo(3) },
    ])
    const old = assessClient(
      client({ subscriptions: [sub({ status: 'cancelled', cancelledAt: daysAgo(90) })] }),
      rules,
      NOW,
    )
    expect(old.reasons).toEqual([])
  })

  it('ignores rules that are off and unknown inputs', () => {
    const off = {
      ...rules,
      overdueDays: null,
      silenceDays: null,
      breachedTickets: null,
      npsAtMost: null,
      healthBelow: null,
    }
    const result = assessClient(
      client({
        subscriptions: [sub()],
        invoices: [{ id: 'inv_1', status: 'issued', dueDate: daysAgo(100) }],
        breachedTicketIds: ['t1'],
        nps: [{ id: 'n', score: 0, respondedAt: daysAgo(1) }],
        health: 1,
      }),
      off,
      NOW,
    )
    expect(result.reasons).toEqual([])
    expect(assessClient(client({ health: null }), rules, NOW).reasons).toEqual([])
  })
})

describe('presentation', () => {
  it('sorts risk first and words every reason', () => {
    const a = assessClient(client({ ref: { type: 'company', id: 'a' }, name: 'Б' }), rules, NOW)
    const b = assessClient(
      client({ ref: { type: 'company', id: 'b' }, name: 'А', health: 1 }),
      rules,
      NOW,
    )
    expect(sortClientAssessments([a, b]).map((item) => item.ref.id)).toEqual(['b', 'a'])
    expect(clientRiskReasonText({ code: 'overdue_invoice', invoiceId: 'i', days: 20 })).toBe(
      'счёт просрочен на 20 дн.',
    )
    expect(clientRiskReasonText({ code: 'low_health', score: 10 }, 'en')).toBe(
      'low client health: 10',
    )
  })
})
