import type { AuthorityConcept } from './authority'

export type ConflictConcept = AuthorityConcept | 'expected_vs_paid'

/** Blueprint §20. Conflicts are recorded and exposed, never silently collapsed. */
export type Conflict = {
  concept: ConflictConcept
  canonicalEntityId: string
  sourceA: string
  sourceB: string
  valueA: string | number
  valueB: string | number
  resolutionPolicy: 'authority' | 'kept_separate'
  resolvedValue: string | number | null
  reason: string
  resolvedAt: string
}

/** Relative difference above which two monetary facts about one outcome are "material". */
export const MATERIAL_MONEY_DIFFERENCE = 0.01

export function isMaterialDifference(a: number, b: number): boolean {
  if (a === b) return false
  const base = Math.max(Math.abs(a), Math.abs(b))
  return base === 0 ? false : Math.abs(a - b) / base > MATERIAL_MONEY_DIFFERENCE
}
