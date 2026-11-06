import type { Connection } from './workspace'

/** Authority is concept-specific (blueprint §19). */
export const AUTHORITY_CONCEPTS = [
  'customer_identity',
  'outcome_state',
  'expected_value',
  'paid_revenue',
  'product_data',
  'web_source',
] as const
export type AuthorityConcept = (typeof AUTHORITY_CONCEPTS)[number]

export type SourceAuthorityPolicy = {
  workspaceId: string
  version: number
  /** Ordered connection ids: earlier wins. Connections absent from the list never win. */
  order: Record<AuthorityConcept, string[]>
  /** Whether the user confirmed the policy. Suggestions are never applied silently. */
  confirmed: boolean
}

export type AuthoritySuggestion = {
  concept: AuthorityConcept
  order: string[]
  reason: string
}

/**
 * Suggest a policy from declared capabilities — never from provider names (blueprint §19, §71).
 */
export function suggestAuthority(connections: readonly Connection[]): AuthoritySuggestion[] {
  const business = [...connections]
    .filter((c) => c.kind === 'business')
    .sort((a, b) => a.position - b.position)

  const rank = (predicate: (c: Connection) => boolean) => [
    ...business.filter(predicate).map((c) => c.id),
    ...business.filter((c) => !predicate(c)).map((c) => c.id),
  ]
  const only = (predicate: (c: Connection) => boolean) =>
    business.filter(predicate).map((c) => c.id)

  const hasOutcomes = (c: Connection) =>
    c.capabilities.opportunities || c.capabilities.bookings || c.capabilities.orders

  return [
    {
      concept: 'customer_identity',
      order: rank((c) => c.capabilities.customers),
      reason: 'Sources declaring customer records, in configured source order.',
    },
    {
      concept: 'outcome_state',
      order: only(hasOutcomes),
      reason: 'Sources that own outcome-bearing records (opportunities, bookings, orders).',
    },
    {
      concept: 'expected_value',
      order: only((c) => c.capabilities.expectedValue),
      reason: 'Sources declaring expected value on open outcomes.',
    },
    {
      concept: 'paid_revenue',
      order: only((c) => c.capabilities.payments && c.capabilities.verifiedRevenue),
      reason:
        'Only sources with provider-confirmed payments can be authoritative for paid revenue.',
    },
    {
      concept: 'product_data',
      order: rank((c) => c.capabilities.products || c.capabilities.services),
      reason: 'Sources declaring product/service catalogs.',
    },
    {
      concept: 'web_source',
      order: connections.filter((c) => c.kind === 'auxiliary').map((c) => c.id),
      reason: 'Tracking/analytics identifiers outrank manually entered source fields.',
    },
  ]
}

export function policyFromSuggestions(
  workspaceId: string,
  suggestions: readonly AuthoritySuggestion[],
  version = 1,
): SourceAuthorityPolicy {
  const order = Object.fromEntries(suggestions.map((s) => [s.concept, s.order])) as Record<
    AuthorityConcept,
    string[]
  >
  return { workspaceId, version, order, confirmed: false }
}

/** Pick the winning candidate by authority order; returns undefined when no source is allowed. */
export function pickAuthoritative<T extends { connectionId: string }>(
  policy: SourceAuthorityPolicy,
  concept: AuthorityConcept,
  candidates: readonly T[],
): T | undefined {
  // A policy saved before a concept existed has no order for it: no source is allowed.
  const order = policy.order[concept] ?? []
  let best: T | undefined
  let bestRank = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const rank = order.indexOf(candidate.connectionId)
    if (rank !== -1 && rank < bestRank) {
      best = candidate
      bestRank = rank
    }
  }
  return best
}
