export const FREE_AI_REQUEST_LIMIT = 15

/**
 * Free Revenue Control AI usage is lifetime-scoped, not a trial or calendar-month allowance.
 * A fixed half-open metering window lets the existing durable usage table enforce it atomically
 * without a schema migration. Paid subscriptions continue to use their own monthly windows.
 */
export const FREE_AI_USAGE_PERIOD = {
  start: '1970-01-01T00:00:00.000Z',
  end: '9999-12-31T23:59:59.999Z',
} as const

export const AI_ALLOWANCE_BUCKETS = [
  'FREE_ALLOWANCE',
  'PAID_PLAN_ALLOWANCE',
  'ADDON_ALLOWANCE',
] as const
export type AiAllowanceBucket = (typeof AI_ALLOWANCE_BUCKETS)[number]

export const FREE_ACCESS_STATUSES = ['ACTIVE', 'EXHAUSTED', 'CONVERTED'] as const
export type FreeAccessStatus = (typeof FREE_ACCESS_STATUSES)[number]

/**
 * Server-owned no-card access record. Historical `trial_grants` rows stay untouched; this table is
 * the new reader/writer surface. Limit/used/remaining are projected from the meter, not rewritten
 * as independent money facts.
 */
export type FreeAccess = {
  workspaceId: string
  activatedAt: string
  firstBriefGeneratedAt: string | null
  firstBriefViewedAt: string | null
  status: FreeAccessStatus
  aiLimit: number
  aiUsed: number
  aiRemaining: number
}

export function deriveFreeAccessStatus(input: {
  paid: boolean
  remaining: number
}): FreeAccessStatus {
  if (input.paid) return 'CONVERTED'
  if (input.remaining <= 0) return 'EXHAUSTED'
  return 'ACTIVE'
}

export function projectFreeAccess(input: {
  workspaceId: string
  activatedAt: string
  firstBriefGeneratedAt: string | null
  firstBriefViewedAt: string | null
  paid: boolean
  limit: number
  used: number
}): FreeAccess {
  const aiLimit = Math.max(0, Math.floor(input.limit))
  const aiUsed = Math.max(0, Math.floor(input.used))
  const aiRemaining = Math.max(0, aiLimit - aiUsed)
  return {
    workspaceId: input.workspaceId,
    activatedAt: input.activatedAt,
    firstBriefGeneratedAt: input.firstBriefGeneratedAt,
    firstBriefViewedAt: input.firstBriefViewedAt,
    status: deriveFreeAccessStatus({ paid: input.paid, remaining: aiRemaining }),
    aiLimit,
    aiUsed,
    aiRemaining,
  }
}

export type AiUsageEvent = {
  id: string
  workspaceId: string
  bucket: AiAllowanceBucket
  at: string
}

export type FreeAccessLifecycle = {
  ensure(workspaceId: string, at: Date): Promise<void>
  recordBriefGenerated(workspaceId: string, at: Date): Promise<void>
  recordBriefViewed(workspaceId: string, at: Date): Promise<void>
  project(input: {
    workspaceId: string
    paid: boolean
    limit: number
    used: number
    at: Date
  }): Promise<FreeAccess>
}

export function aiAllowanceBucket(input: {
  paid: boolean
  planAllowance: number
  usedAfterConsume: number
}): AiAllowanceBucket {
  if (!input.paid) return 'FREE_ALLOWANCE'
  if (input.usedAfterConsume > input.planAllowance) return 'ADDON_ALLOWANCE'
  return 'PAID_PLAN_ALLOWANCE'
}
