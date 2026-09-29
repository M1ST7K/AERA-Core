export const TRIAL_DURATION_DAYS = 7
export const TRIAL_DURATION_MS = TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000

export type TrialGrantSource = 'FIRST_INTEGRATION_ACTIVATED'

export type TrialGrant = {
  id: string
  userId: string
  workspaceId: string
  startedAt: string
  endsAt: string
  endedAt: string | null
  source: TrialGrantSource
  createdAt: string
}

export type TrialClaimInput = Omit<TrialGrant, 'endedAt'>

export type TrialClaimResult =
  | { outcome: 'CREATED'; grant: TrialGrant }
  | { outcome: 'EXISTING_WORKSPACE'; grant: TrialGrant }
  | { outcome: 'USER_ALREADY_USED'; grant: TrialGrant }

export type TrialStatus = 'NOT_STARTED' | 'TRIALING' | 'EXPIRED' | 'INELIGIBLE'

export type TrialSnapshot = {
  status: TrialStatus
  startedAt: string | null
  endsAt: string | null
  daysRemaining: number | null
}

export function trialEndsAt(startedAt: string): string {
  return new Date(Date.parse(startedAt) + TRIAL_DURATION_MS).toISOString()
}

export function trialSnapshot(grant: TrialGrant, now: Date): TrialSnapshot {
  const remainingMs = Date.parse(grant.endsAt) - now.getTime()
  return {
    status: remainingMs > 0 ? 'TRIALING' : 'EXPIRED',
    startedAt: grant.startedAt,
    endsAt: grant.endsAt,
    daysRemaining: Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000))),
  }
}

export const TRIAL_NOT_STARTED: TrialSnapshot = {
  status: 'NOT_STARTED',
  startedAt: null,
  endsAt: null,
  daysRemaining: null,
}

export const TRIAL_INELIGIBLE: TrialSnapshot = {
  status: 'INELIGIBLE',
  startedAt: null,
  endsAt: null,
  daysRemaining: null,
}
