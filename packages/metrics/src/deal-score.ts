import type { ResolvedOutcome } from './resolve'
import { FORECAST_CATEGORY_OF_STATE, STALE_OPEN_DEAL_MS } from './forecast'

export const DEAL_SCORE_MODEL = 'rules-v1'

export type DealScoreFactorKey =
  | 'stage_commit'
  | 'stage_best_case'
  | 'stage_pipeline'
  | 'value_known'
  | 'value_missing'
  | 'recent_change'
  | 'stale'
  | 'long_stale'
  | 'partial_payment'
  | 'source_stale'

export type DealScoreFactor = { key: DealScoreFactorKey; points: number }

export type DealScore = {
  outcomeId: string
  label: string | null
  /** The deal's id in its source system, for finding it there. */
  externalId: string | null
  state: ResolvedOutcome['state']
  category: 'commit' | 'best_case' | 'pipeline'
  expectedValueMinor: number | null
  connectionId: string | null
  lastChangeAt: string
  ageDays: number
  score: number
  band: 'high' | 'medium' | 'low'
  factors: DealScoreFactor[]
}

const DAY_MS = 86_400_000
const BASE = 50

const POINTS: Readonly<Record<DealScoreFactorKey, number>> = {
  stage_commit: 25,
  stage_best_case: 10,
  stage_pipeline: -5,
  value_known: 5,
  value_missing: -10,
  recent_change: 10,
  stale: -20,
  long_stale: -30,
  partial_payment: 15,
  source_stale: -10,
}

/**
 * Deterministic close-likelihood score for one open deal. Every point comes from a named factor
 * the user can see; there is no hidden model. Closed deals are not scored.
 */
export function scoreDeal(
  outcome: ResolvedOutcome,
  input: { now: Date; staleConnectionIds: ReadonlySet<string> },
): DealScore | null {
  const category = FORECAST_CATEGORY_OF_STATE[outcome.state]
  if (!category) return null
  const factors: DealScoreFactor[] = []
  const add = (key: DealScoreFactorKey) => factors.push({ key, points: POINTS[key] })

  add(
    category === 'commit'
      ? 'stage_commit'
      : category === 'best_case'
        ? 'stage_best_case'
        : 'stage_pipeline',
  )
  add(outcome.expectedValueBase === null ? 'value_missing' : 'value_known')

  const lastChange = outcome.cluster.members.reduce(
    (latest, member) => (member.updatedAt > latest ? member.updatedAt : latest),
    outcome.cluster.occurredAt,
  )
  const idle = input.now.getTime() - Date.parse(lastChange)
  if (Number.isFinite(idle)) {
    if (idle > 2 * STALE_OPEN_DEAL_MS) add('long_stale')
    else if (idle > STALE_OPEN_DEAL_MS) add('stale')
    else if (idle <= 7 * DAY_MS) add('recent_change')
  }
  if (outcome.payments.length > 0) add('partial_payment')
  if (outcome.stateConnectionId && input.staleConnectionIds.has(outcome.stateConnectionId))
    add('source_stale')

  const raw = BASE + factors.reduce((sum, factor) => sum + factor.points, 0)
  const score = Math.max(0, Math.min(100, raw))
  const label =
    outcome.cluster.members.find((member) => member.attributes.displayLabel)?.attributes
      .displayLabel ?? null
  const outcomeRecord =
    outcome.cluster.members.find((member) => member.connectionId === outcome.stateConnectionId) ??
    outcome.cluster.members[0]
  const age = input.now.getTime() - Date.parse(outcome.cluster.occurredAt)
  return {
    outcomeId: outcome.cluster.id,
    label,
    externalId: outcomeRecord?.source.providerEntityId ?? null,
    state: outcome.state,
    category,
    expectedValueMinor: outcome.expectedValueBase,
    connectionId: outcome.stateConnectionId,
    lastChangeAt: lastChange,
    ageDays: Number.isFinite(age) ? Math.max(0, Math.floor(age / DAY_MS)) : 0,
    score,
    band: score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low',
    factors,
  }
}

/** Open deals, best first; ties break by id so pages are stable. */
export function scoreOpenDeals(
  outcomes: readonly ResolvedOutcome[],
  input: { now: Date; staleConnectionIds: ReadonlySet<string> },
): DealScore[] {
  return outcomes
    .map((outcome) => scoreDeal(outcome, input))
    .filter((score): score is DealScore => score !== null)
    .sort((a, b) => b.score - a.score || (a.outcomeId < b.outcomeId ? -1 : 1))
}
