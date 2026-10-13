import type { PlanCode } from './billing'

export const AI_USAGE_STATUSES = ['RESERVED', 'CONSUMED', 'RELEASED'] as const
export type AiUsageStatus = (typeof AI_USAGE_STATUSES)[number]

/**
 * Canonical planning allowances used only when seeding a new versioned paid offer.
 * Runtime Ask authority reads the persisted purchased offer allowance instead of this map.
 */
export const CANONICAL_MONTHLY_PLAN_AI_ACTIONS = {
  START: 2_000,
  BUSINESS: 10_000,
  PRO: 50_000,
} as const satisfies Record<PlanCode, number>

export const ASK_RESULT_REPLAY_HOURS = 24

export type AiUsageBudgetSnapshot = {
  workspaceId: string
  periodStart: string
  periodEnd: string
  planPriceId: string
  allowance: number
  consumed: number
  reserved: number
  remaining: number
}

export type AiUsageReservation = {
  id: string
  workspaceId: string
  actorId: string
  idempotencyKey: string
  requestHash: string
  status: AiUsageStatus
  periodStart: string
  periodEnd: string
  planPriceId: string
  allowance: number
  createdAt: string
  updatedAt: string
  consumedAt: string | null
  releasedAt: string | null
  resultExpiresAt: string | null
}
