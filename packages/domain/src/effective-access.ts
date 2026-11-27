import type { SubscriptionStatus } from './billing'
import type { FreeAccessStatus } from './free-access'
import type { OnboardingReader, OnboardingStage, TrialGrant } from './onboarding'
import { isRegistrationTrialClock, type RegistrationTrialClock } from './trial'

export const EFFECTIVE_ACCESS_MODES = ['FULL', 'READ_ONLY', 'BLOCKED'] as const
export type EffectiveAccessMode = (typeof EFFECTIVE_ACCESS_MODES)[number]

export const PRODUCT_ACCESS_STATES = ['SETUP', 'FREE', 'PAID', 'READ_ONLY', 'BLOCKED'] as const
export type ProductAccessState = (typeof PRODUCT_ACCESS_STATES)[number]

export const EFFECTIVE_ACCESS_REASONS = [
  'PAID_PERIOD_ACTIVE',
  'PAID_PAST_DUE',
  'PAID_GRACE_PERIOD',
  'FREE_ACCESS',
  // Legacy values remain in the stable vocabulary so historical snapshots can still be decoded.
  'TRIAL_ACTIVE',
  'PAID_PERIOD_MISSING',
  'PAID_PERIOD_EXPIRED',
  'PAID_PERIOD_INVALID',
  'TRIAL_NOT_STARTED',
  'TRIAL_EXPIRED',
  'TRIAL_GRANT_INVALID',
  'TRIAL_AUTHORITY_MISSING',
  'NO_ACCESS_AUTHORITY',
  'POLICY_UNRESOLVED',
] as const
export type EffectiveAccessReason = (typeof EFFECTIVE_ACCESS_REASONS)[number]

/** TRIAL_GRANT/NONE remain decodable historical values; new Revenue Control decisions emit FREE_ACCESS. */
export type EffectiveAccessSource = 'PAID_SUBSCRIPTION' | 'FREE_ACCESS' | 'TRIAL_GRANT' | 'NONE'

/** Minimal subscription read model needed to resolve product access. */
export type SubscriptionAccessState = {
  workspaceId: string
  status: SubscriptionStatus
  currentPeriodEnd: string | null
  /** Registration trial instants. Absent on demo/legacy workspaces without a calendar grant. */
  trialStartedAt?: string | null
  trialEndsAt?: string | null
  /**
   * The registration trial ended without payment and this workspace holds the owner's one Free
   * plan (a new price list is on sale, the owner email is verified, it is the owner's registration
   * workspace). It then continues on Free instead of being frozen.
   */
  freePlan?: boolean
  /** Free would apply but the owner must verify a phone first; the trial stays frozen meanwhile. */
  freePlanStep?: 'VERIFY_PHONE'
}

/** Read-only billing authority. It intentionally exposes no provider/payment identifiers or writes. */
export interface BillingReader {
  getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined>
}

/**
 * Server-owned product-access decision. Capability quotas and RBAC remain separate authorities.
 * Revenue Control has a no-card free baseline; a valid paid period overrides it, but a missing or
 * lapsed subscription never starts a time-limited trial and never freezes the free product loop.
 */
export type EffectiveAccessSnapshot = {
  mode: EffectiveAccessMode
  reason: EffectiveAccessReason
  source: EffectiveAccessSource
  effectiveUntil: string | null
  subscriptionStatus: SubscriptionStatus | null
}

export type EffectiveAccessInput = {
  subscription?: SubscriptionAccessState
  /** Historical compatibility only. TrialGrant is no longer a Revenue Control access authority. */
  trialGrant?: TrialGrant
  now: Date
}

function parsedInstant(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function freeAccess(subscriptionStatus: SubscriptionStatus | null): EffectiveAccessSnapshot {
  return {
    mode: 'FULL',
    reason: 'FREE_ACCESS',
    source: 'FREE_ACCESS',
    effectiveUntil: null,
    subscriptionStatus,
  }
}

function registrationClock(
  subscription: SubscriptionAccessState | undefined,
): RegistrationTrialClock | null {
  if (!subscription) return null
  const clock = { startedAt: subscription.trialStartedAt, endsAt: subscription.trialEndsAt }
  return isRegistrationTrialClock(clock) ? clock : null
}

/**
 * Deterministic Revenue Control access resolver.
 *
 * A paid ACTIVE subscription is authoritative only while its currentPeriodEnd is a valid future
 * instant. Failed-payment recovery (PAST_DUE / GRACE_PERIOD) is READ_ONLY, not a freeze and not
 * a return to the free Ask allowance. Historical TrialGrant rows are ignored. A registration
 * calendar trial (7×24h UTC) grants FULL until endsAt, then a paywall with no debt.
 */
export function resolveEffectiveAccess(input: EffectiveAccessInput): EffectiveAccessSnapshot {
  const subscription = input.subscription
  const status = subscription?.status ?? null
  const nowMs = input.now.getTime()
  const periodEnd = subscription?.currentPeriodEnd
    ? parsedInstant(subscription.currentPeriodEnd)
    : null

  if (subscription?.status === 'ACTIVE' && periodEnd !== null && periodEnd > nowMs) {
    return {
      mode: 'FULL',
      reason: 'PAID_PERIOD_ACTIVE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: new Date(periodEnd).toISOString(),
      subscriptionStatus: subscription.status,
    }
  }

  if (status === 'PAST_DUE' || status === 'GRACE_PERIOD') {
    return {
      mode: 'READ_ONLY',
      reason: status === 'GRACE_PERIOD' ? 'PAID_GRACE_PERIOD' : 'PAID_PAST_DUE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: periodEnd !== null ? new Date(periodEnd).toISOString() : null,
      subscriptionStatus: status,
    }
  }

  const trial = registrationClock(subscription)
  if (trial) {
    const endsMs = parsedInstant(trial.endsAt)!
    if (endsMs > nowMs) {
      return {
        mode: 'FULL',
        reason: 'TRIAL_ACTIVE',
        source: 'TRIAL_GRANT',
        effectiveUntil: new Date(endsMs).toISOString(),
        subscriptionStatus: 'TRIALING',
      }
    }
    if (subscription?.freePlan) return freeAccess(status)
    return {
      mode: 'BLOCKED',
      reason: 'TRIAL_EXPIRED',
      source: 'TRIAL_GRANT',
      effectiveUntil: new Date(endsMs).toISOString(),
      subscriptionStatus: 'EXPIRED',
    }
  }

  return freeAccess(status)
}

/**
 * Expired unpaid registration trial closes product data (FrozenGate). Failed-payment recovery
 * stays READ_ONLY. Historical TrialGrant rows never freeze a workspace.
 */
export function isWorkspaceFrozen(input: {
  access: EffectiveAccessSnapshot
  onboardingStage: OnboardingStage | null
  trialGranted: boolean
}): boolean {
  void input.onboardingStage
  void input.trialGranted
  return input.access.reason === 'TRIAL_EXPIRED' && input.access.mode === 'BLOCKED'
}

/**
 * Resolves commercial access without consulting TrialGrant. `onboarding` remains accepted only for
 * source compatibility with existing callers and can be removed in a later contract cleanup.
 */
export async function resolveWorkspaceFreeze(
  workspaceId: string,
  authority: { billing: BillingReader; onboarding: OnboardingReader; now: Date },
): Promise<{ frozen: boolean; access: EffectiveAccessSnapshot }> {
  const subscription = await authority.billing.getSubscriptionAccess(workspaceId)
  const access = resolveEffectiveAccess({
    ...(subscription ? { subscription } : {}),
    now: authority.now,
  })
  return {
    frozen: isWorkspaceFrozen({
      access,
      onboardingStage: null,
      trialGranted: access.source === 'TRIAL_GRANT',
    }),
    access,
  }
}

/**
 * Product-loop state. Exhausted Ask quota stays FREE (paywall only on Ask). READ_ONLY is reserved
 * for failed-payment recovery, not for the 15-question free allowance.
 */
export function resolveProductAccess(input: {
  workspaceStatus?: 'active' | 'suspended' | 'deleted'
  onboardingStage?: OnboardingStage | null
  access: EffectiveAccessSnapshot
  freeAccessStatus?: FreeAccessStatus | null
}): ProductAccessState {
  if (input.workspaceStatus === 'suspended' || input.workspaceStatus === 'deleted') return 'BLOCKED'
  if (input.access.source === 'PAID_SUBSCRIPTION' && input.access.mode === 'FULL') return 'PAID'
  if (input.access.reason === 'TRIAL_EXPIRED') return 'BLOCKED'
  if (
    input.access.subscriptionStatus === 'PAST_DUE' ||
    input.access.subscriptionStatus === 'GRACE_PERIOD'
  )
    return 'READ_ONLY'
  if (input.access.reason === 'TRIAL_ACTIVE') return 'FREE'
  if (input.onboardingStage !== 'activated' && !input.freeAccessStatus) return 'SETUP'
  return 'FREE'
}
