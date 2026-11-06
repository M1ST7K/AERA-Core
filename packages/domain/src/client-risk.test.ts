import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CLIENT_RISK_RULES,
  assessClient,
  parseClientRiskRules,
  resolveClientRiskRules,
  type ClientRiskInput,
} from './client-risk'

const NOW = new Date('2026-10-30T12:00:00.000Z')

function client(overrides: Partial<ClientRiskInput> = {}): ClientRiskInput {
  return {
    ref: { type: 'company', id: 'company-1' },
    name: 'ООО Север',
    ownerId: 'user-1',
    subscriptions: [],
    invoices: [],
    payments: [],
    breachedTicketIds: [],
    nps: [],
    health: null,
    ...overrides,
  }
}

describe('client risk lifecycle', () => {
  it('supports partial rule patches, nullable optional thresholds and reset defaults', () => {
    const current = resolveClientRiskRules({ overdueDays: 20, healthBelow: null })
    const parsed = parseClientRiskRules({ overdueDays: 7, npsAtMost: null }, current)
    expect(parsed).toEqual({
      rules: {
        ...DEFAULT_CLIENT_RISK_RULES,
        overdueDays: 7,
        healthBelow: null,
        npsAtMost: null,
      },
    })
    expect(resolveClientRiskRules(null)).toEqual(DEFAULT_CLIENT_RISK_RULES)
    expect(parseClientRiskRules({ onboardingDays: null }, current)).toEqual({
      field: 'onboardingDays',
    })
    expect(parseClientRiskRules({ unknownRule: 1 }, current)).toEqual({ field: 'unknownRule' })
  })

  it('moves through onboarding, active, usage_drop and renewal deterministically', () => {
    const onboarding = assessClient(
      client({
        payments: [
          {
            kind: 'payment',
            amountMinor: 10_000,
            currency: 'RUB',
            receivedAt: '2026-10-15T12:00:00.000Z',
          },
        ],
      }),
      DEFAULT_CLIENT_RISK_RULES,
      NOW,
    )
    expect(onboarding.state).toBe('onboarding')

    const active = assessClient(
      client({
        payments: [
          {
            kind: 'payment',
            amountMinor: 10_000,
            currency: 'RUB',
            receivedAt: '2026-09-15T12:00:00.000Z',
          },
        ],
      }),
      DEFAULT_CLIENT_RISK_RULES,
      NOW,
    )
    expect(active.state).toBe('active')

    const usageDrop = assessClient(
      client({
        payments: [
          {
            kind: 'payment',
            amountMinor: 100_000,
            currency: 'RUB',
            receivedAt: '2026-06-15T12:00:00.000Z',
          },
          {
            kind: 'payment',
            amountMinor: 20_000,
            currency: 'RUB',
            receivedAt: '2026-09-15T12:00:00.000Z',
          },
        ],
      }),
      DEFAULT_CLIENT_RISK_RULES,
      NOW,
    )
    expect(usageDrop.state).toBe('usage_drop')

    const renewal = assessClient(
      client({
        subscriptions: [
          {
            id: 'sub-1',
            status: 'active',
            interval: 'year',
            startDate: '2025-11-15T00:00:00.000Z',
            nextInvoiceDate: '2026-11-15T00:00:00.000Z',
            cancelledAt: null,
          },
        ],
        payments: [
          {
            kind: 'payment',
            amountMinor: 100_000,
            currency: 'RUB',
            receivedAt: '2026-09-15T12:00:00.000Z',
          },
        ],
      }),
      DEFAULT_CLIENT_RISK_RULES,
      NOW,
    )
    expect(renewal.state).toBe('renewal')
  })

  it('treats breached SLA, NPS and health as churn-risk evidence without commerce rows', () => {
    const assessment = assessClient(
      client({
        breachedTicketIds: ['ticket-2', 'ticket-1'],
        nps: [{ id: 'nps-1', score: 4, respondedAt: '2026-10-20T12:00:00.000Z' }],
        health: 25,
      }),
      DEFAULT_CLIENT_RISK_RULES,
      NOW,
    )
    expect(assessment.state).toBe('churn_risk')
    expect(assessment.reasons.map((reason) => reason.code)).toEqual([
      'breached_tickets',
      'nps_detractor',
      'low_health',
    ])
  })

  it('keeps the risk episode key stable while only overdue/silence day counters grow', () => {
    const input = client({
      subscriptions: [
        {
          id: 'sub-1',
          status: 'active',
          interval: 'month',
          startDate: '2026-01-01T00:00:00.000Z',
          nextInvoiceDate: null,
          cancelledAt: null,
        },
      ],
      invoices: [{ id: 'inv-1', status: 'issued', dueDate: '2026-08-01T00:00:00.000Z' }],
    })
    const first = assessClient(input, DEFAULT_CLIENT_RISK_RULES, NOW)
    const later = assessClient(
      input,
      DEFAULT_CLIENT_RISK_RULES,
      new Date('2026-11-02T12:00:00.000Z'),
    )
    expect(first.state).toBe('churn_risk')
    expect(later.state).toBe('churn_risk')
    expect(first.riskKey).toBe(later.riskKey)
  })

  it('does not compare payment decline across mixed currencies', () => {
    const assessment = assessClient(
      client({
        payments: [
          {
            kind: 'payment',
            amountMinor: 100_000,
            currency: 'RUB',
            receivedAt: '2026-06-15T12:00:00.000Z',
          },
          {
            kind: 'payment',
            amountMinor: 1_000,
            currency: 'USD',
            receivedAt: '2026-09-15T12:00:00.000Z',
          },
        ],
      }),
      DEFAULT_CLIENT_RISK_RULES,
      NOW,
    )
    expect(assessment.paid).toBeNull()
    expect(assessment.declinePercent).toBeNull()
    expect(assessment.state).not.toBe('usage_drop')
  })
})
