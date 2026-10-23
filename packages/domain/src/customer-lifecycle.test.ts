import { describe, expect, it } from 'vitest'
import {
  averageScore,
  breachState,
  budgetSpent,
  chooseAssignee,
  dynamicMembers,
  effectResult,
  feedbackScore,
  healthFromFactors,
  npsIndex,
  LifecycleValidationError,
  subjectMatches,
} from './customer-lifecycle'

describe('customer lifecycle figures', () => {
  it('rejects out-of-range scores instead of coercing them', () => {
    expect(feedbackScore('nps', 0)).toBe(0)
    expect(feedbackScore('nps', 10)).toBe(10)
    expect(() => feedbackScore('nps', -1)).toThrow(LifecycleValidationError)
    expect(() => feedbackScore('nps', 11)).toThrow(LifecycleValidationError)
    expect(() => feedbackScore('nps', -100)).toThrow(LifecycleValidationError)
    expect(() => feedbackScore('csat', 0)).toThrow(LifecycleValidationError)
    expect(() => feedbackScore('ces', 8)).toThrow(LifecycleValidationError)
  })

  it('leaves aggregates null when nothing valid was stored', () => {
    expect(averageScore([])).toBeNull()
    expect(averageScore([1, 5])).toBe(3)
    expect(npsIndex([])).toBeNull()
    expect(npsIndex([10, 9, 0, 8])).toBe(25)
    expect(npsIndex([6])).toBe(-100)
  })

  it('does not derive health from anything except stored factors with evidence', () => {
    expect(healthFromFactors([])).toBeNull()
    expect(
      healthFromFactors([
        {
          id: 'hf',
          subjectId: 'sub',
          factor: 'usage',
          evidence: 'logged in 4 of the last 7 days',
          weight: 80,
          recordedAt: '2026-10-22T00:00:00.000Z',
        },
      ]),
    ).toBe(80)
  })

  it('keeps spend null until a same-currency provider event exists', () => {
    expect(budgetSpent([], 'RUB')).toBeNull()
    expect(
      budgetSpent(
        [
          {
            id: 'ev',
            resourceId: 'aud',
            kind: 'ad_spend',
            amountMinor: 500,
            currency: 'USD',
            occurredAt: '2026-10-22T00:00:00.000Z',
          },
        ],
        'RUB',
      ),
    ).toBeNull()
  })

  it('computes membership from the stored rule', () => {
    const rule = { op: 'eq' as const, field: 'plan', value: 'pro' }
    expect(subjectMatches(rule, { plan: 'pro' })).toBe(true)
    expect(subjectMatches(rule, { plan: 'free' })).toBe(false)
    expect(subjectMatches(rule, {})).toBe(false)
    const members = dynamicMembers(
      {
        id: 'seg',
        name: 'Pro',
        mode: 'dynamic',
        rules: rule,
        updatedAt: '2026-10-22T00:00:00.000Z',
      },
      [
        {
          id: 'a',
          displayName: 'A',
          attributes: { plan: 'pro' },
          updatedAt: '2026-10-22T00:00:00.000Z',
        },
        {
          id: 'b',
          displayName: 'B',
          attributes: { plan: 'free' },
          updatedAt: '2026-10-22T00:00:00.000Z',
        },
      ],
      '2026-10-22T00:00:00.000Z',
    )
    expect(members.map((member) => member.subjectId)).toEqual(['a'])
  })

  it('does not invent an SLA breach when no due time is stored', () => {
    expect(breachState({ dueAt: null, closedAt: null }, '2026-10-22T00:00:00.000Z')).toBeNull()
    expect(
      breachState(
        { dueAt: '2026-10-21T00:00:00.000Z', closedAt: null },
        '2026-10-22T00:00:00.000Z',
      ),
    ).toBe(true)
  })

  it('routes only to an agent with the skill and remaining capacity', () => {
    expect(
      chooseAssignee({
        skill: 'billing',
        agents: [
          { id: 'full', skill: 'billing', capacity: 1 },
          { id: 'open', skill: 'billing', capacity: 2 },
          { id: 'other', skill: 'general', capacity: 5 },
        ],
        openByAgent: new Map([
          ['full', 1],
          ['open', 1],
        ]),
      }),
    ).toBe('open')
    expect(
      chooseAssignee({
        skill: 'billing',
        agents: [{ id: 'unknown', skill: 'billing', capacity: null }],
        openByAgent: new Map(),
      }),
    ).toBeNull()
  })

  it('does not report a send from a queue row that has no provider acceptance', () => {
    const result = effectResult(
      {
        id: 'eff',
        resourceId: 'mail',
        action: 'marketing_email.send',
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        status: 'queued',
        confirmation: 'SEND',
        actorId: 'user',
        auditId: 'aud',
        providerEventId: null,
        createdAt: '2026-10-22T00:00:00.000Z',
      },
      [],
    )
    expect(result.ok).toBe(true)
    expect(result.sent).toBe(false)
    expect(result.auditId).toBe('aud')
  })
})
