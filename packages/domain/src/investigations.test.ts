import { describe, expect, it } from 'vitest'
import {
  assertInvestigationTransition,
  canTransitionInvestigation,
  investigationAllowsContribution,
  investigationAllowsManagement,
  InvestigationTransitionError,
} from './investigations'

describe('Investigation lifecycle', () => {
  it('allows only the accepted V2.2 transitions', () => {
    expect(canTransitionInvestigation('open', 'resolved')).toBe(true)
    expect(canTransitionInvestigation('resolved', 'open')).toBe(true)
    expect(canTransitionInvestigation('open', 'archived')).toBe(true)
    expect(canTransitionInvestigation('resolved', 'archived')).toBe(true)

    expect(canTransitionInvestigation('open', 'open')).toBe(false)
    expect(canTransitionInvestigation('resolved', 'resolved')).toBe(false)
    expect(canTransitionInvestigation('archived', 'open')).toBe(false)
    expect(canTransitionInvestigation('archived', 'resolved')).toBe(false)
    expect(canTransitionInvestigation('archived', 'archived')).toBe(false)
  })

  it('treats archived Investigations as terminal and resolved as non-contributable', () => {
    expect(investigationAllowsContribution('open')).toBe(true)
    expect(investigationAllowsContribution('resolved')).toBe(false)
    expect(investigationAllowsContribution('archived')).toBe(false)

    expect(investigationAllowsManagement('open')).toBe(true)
    expect(investigationAllowsManagement('resolved')).toBe(true)
    expect(investigationAllowsManagement('archived')).toBe(false)
  })

  it('fails explicitly on an invalid transition', () => {
    expect(() => assertInvestigationTransition('archived', 'open')).toThrow(
      InvestigationTransitionError,
    )
  })
})
