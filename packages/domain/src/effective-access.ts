import type { SubscriptionStatus } from './billing'
import type { OnboardingReader, OnboardingStage, TrialGrant } from './onboarding'

export const EFFECTIVE_ACCESS_MODES = ['FULL', 'READ_ONLY', 'BLOCKED'] as const
export type EffectiveAccessMode = (typeof EFFECTIVE_ACCESS_MODES)[number]

export const EFFECTIVE_ACCESS_REASONS = [
  'PAID_PERIOD_ACTIVE',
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

export type EffectiveAccessSource = 'PAID_SUBSCRIPTION' | 'TRIAL_GRANT' | 'NONE'

/** Minimal subscription read model needed to resolve product access. */
export type SubscriptionAccessState = {
  workspaceId: string
  status: SubscriptionStatus
  currentPeriodEnd: string | null
}

/** Read-only billing authority. It intentionally exposes no provider/payment identifiers or writes. */
export interface BillingReader {
  getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined>
}

/**
 * Server-owned product-access decision. Capability quotas and RBAC remain separate authorities.
 * READ_ONLY is part of the stable public vocabulary but Stage 3A does not emit it until an explicit
 * delinquency policy is approved.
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
  trialGrant?: TrialGrant
  now: Date
}

function parsedInstant(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

type TrialEvaluation =
  | { state: 'missing' }
  | { state: 'invalid' }
  | { state: 'not_started' }
  | { state: 'expired' }
  | { state: 'active'; effectiveUntil: string }

/** TrialGrant is valid on the half-open interval [grantedAt, expiresAt). */
function evaluateTrial(grant: TrialGrant | undefined, nowMs: number): TrialEvaluation {
  if (!grant) return { state: 'missing' }
  const grantedAt = parsedInstant(grant.grantedAt)
  const expiresAt = parsedInstant(grant.expiresAt)
  if (!Number.isFinite(nowMs) || grantedAt === null || expiresAt === null || expiresAt <= grantedAt)
    return { state: 'invalid' }
  if (nowMs < grantedAt) return { state: 'not_started' }
  if (nowMs >= expiresAt) return { state: 'expired' }
  return { state: 'active', effectiveUntil: new Date(expiresAt).toISOString() }
}

function activeTrial(
  grant: TrialGrant | undefined,
  nowMs: number,
): { effectiveUntil: string } | null {
  const evaluation = evaluateTrial(grant, nowMs)
  return evaluation.state === 'active' ? { effectiveUntil: evaluation.effectiveUntil } : null
}

function trialOnlyAccess(
  grant: TrialGrant | undefined,
  nowMs: number,
  subscriptionStatus: SubscriptionStatus | null,
): EffectiveAccessSnapshot {
  const trial = evaluateTrial(grant, nowMs)
  if (trial.state === 'active') {
    return {
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
      source: 'TRIAL_GRANT',
      effectiveUntil: trial.effectiveUntil,
      subscriptionStatus,
    }
  }
  if (trial.state !== 'missing') {
    const reason: EffectiveAccessReason =
      trial.state === 'invalid'
        ? 'TRIAL_GRANT_INVALID'
        : trial.state === 'not_started'
          ? 'TRIAL_NOT_STARTED'
          : 'TRIAL_EXPIRED'
    return {
      mode: 'BLOCKED',
      reason,
      source: 'TRIAL_GRANT',
      effectiveUntil: null,
      subscriptionStatus,
    }
  }
  return {
    mode: 'BLOCKED',
    reason: subscriptionStatus === 'TRIALING' ? 'TRIAL_AUTHORITY_MISSING' : 'NO_ACCESS_AUTHORITY',
    source: 'NONE',
    effectiveUntil: null,
    subscriptionStatus,
  }
}

/**
 * Deterministic effective-access resolver.
 *
 * Paid ACTIVE access always validates currentPeriodEnd instead of trusting durable status alone.
 * PAST_DUE / GRACE_PERIOD intentionally fail closed until the product approves their access mode.
 * Immutable TrialGrant remains the only trial authority; subscription trial timestamps are not read.
 */
export function resolveEffectiveAccess(input: EffectiveAccessInput): EffectiveAccessSnapshot {
  const { subscription, trialGrant } = input
  const nowMs = input.now.getTime()
  const status = subscription?.status ?? null

  if (subscription?.status === 'PAST_DUE' || subscription?.status === 'GRACE_PERIOD') {
    return {
      mode: 'BLOCKED',
      reason: 'POLICY_UNRESOLVED',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: null,
      subscriptionStatus: subscription.status,
    }
  }

  if (subscription?.status === 'ACTIVE') {
    if (subscription.currentPeriodEnd !== null) {
      const periodEnd = parsedInstant(subscription.currentPeriodEnd)
      if (periodEnd !== null && periodEnd > nowMs) {
        return {
          mode: 'FULL',
          reason: 'PAID_PERIOD_ACTIVE',
          source: 'PAID_SUBSCRIPTION',
          effectiveUntil: new Date(periodEnd).toISOString(),
          subscriptionStatus: subscription.status,
        }
      }
      const trial = activeTrial(trialGrant, nowMs)
      if (trial) {
        return {
          mode: 'FULL',
          reason: 'TRIAL_ACTIVE',
          source: 'TRIAL_GRANT',
          effectiveUntil: trial.effectiveUntil,
          subscriptionStatus: subscription.status,
        }
      }
      return {
        mode: 'BLOCKED',
        reason: periodEnd === null ? 'PAID_PERIOD_INVALID' : 'PAID_PERIOD_EXPIRED',
        source: 'PAID_SUBSCRIPTION',
        effectiveUntil: null,
        subscriptionStatus: subscription.status,
      }
    }

    const trial = activeTrial(trialGrant, nowMs)
    if (trial) {
      return {
        mode: 'FULL',
        reason: 'TRIAL_ACTIVE',
        source: 'TRIAL_GRANT',
        effectiveUntil: trial.effectiveUntil,
        subscriptionStatus: subscription.status,
      }
    }
    return {
      mode: 'BLOCKED',
      reason: 'PAID_PERIOD_MISSING',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: null,
      subscriptionStatus: subscription.status,
    }
  }

  return trialOnlyAccess(trialGrant, nowMs, status)
}

/**
 * A frozen workspace keeps account, team and billing open, but product data, syncs, webhooks and
 * the bot stop until it pays. It freezes once the trial clock has started (first integration
 * activated) or a paid subscription existed, and there is neither an active trial nor a paid
 * period. Setup before the first activation stays open, so a new customer can connect a CRM and
 * start the trial.
 */
export function isWorkspaceFrozen(input: {
  access: EffectiveAccessSnapshot
  onboardingStage: OnboardingStage | null
  trialGranted: boolean
}): boolean {
  if (input.access.mode === 'FULL') return false
  const status = input.access.subscriptionStatus
  const paidBefore = status !== null && status !== 'NONE' && status !== 'TRIALING'
  return input.trialGranted || input.onboardingStage === 'activated' || paidBefore
}

/** Reads the commercial and onboarding authorities and decides whether the workspace is frozen. */
export async function resolveWorkspaceFreeze(
  workspaceId: string,
  authority: { billing: BillingReader; onboarding: OnboardingReader; now: Date },
): Promise<{ frozen: boolean; access: EffectiveAccessSnapshot }> {
  const [subscription, trialGrant, onboarding] = await Promise.all([
    authority.billing.getSubscriptionAccess(workspaceId),
    authority.onboarding.getTrialGrantForWorkspace(workspaceId),
    authority.onboarding.getWorkspaceOnboarding(workspaceId),
  ])
  const access = resolveEffectiveAccess({
    ...(subscription ? { subscription } : {}),
    ...(trialGrant ? { trialGrant } : {}),
    now: authority.now,
  })
  return {
    frozen: isWorkspaceFrozen({
      access,
      onboardingStage: onboarding?.stage ?? null,
      trialGranted: trialGrant !== undefined,
    }),
    access,
  }
}
