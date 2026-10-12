import {
  resolveEffectiveAccess,
  type BillingReader,
  type EffectiveAccessSnapshot,
  type OnboardingReader,
} from '@aera/domain'
import { HttpError } from './http'

export type ProductAccessRequirement = 'read' | 'write'

export type ProductAccessAuthority = {
  billing?: BillingReader
  onboarding?: OnboardingReader
  now?: () => Date
}

/**
 * Resolves the same server-owned paid + immutable TrialGrant authority exposed by the
 * entitlements projection. Callers must perform tenant/RBAC/workspace authorization first.
 */
export async function resolveWorkspaceProductAccess(
  workspaceId: string,
  authority: ProductAccessAuthority,
): Promise<EffectiveAccessSnapshot> {
  if (!authority.billing || !authority.onboarding)
    throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')

  const [subscription, trialGrant] = await Promise.all([
    authority.billing.getSubscriptionAccess(workspaceId),
    authority.onboarding.getTrialGrantForWorkspace(workspaceId),
  ])

  return resolveEffectiveAccess({
    ...(subscription ? { subscription } : {}),
    ...(trialGrant ? { trialGrant } : {}),
    now: (authority.now ?? (() => new Date()))(),
  })
}

/**
 * Product-data reads accept FULL and the reserved future READ_ONLY mode. Product writes accept
 * FULL only. BLOCKED never inherits an implicit grace rule; the resolver's reason is preserved
 * in safe machine-readable fields for first-party clients.
 */
export function assertProductAccess(
  snapshot: EffectiveAccessSnapshot,
  requirement: ProductAccessRequirement,
): void {
  if (snapshot.mode === 'FULL') return
  if (requirement === 'read' && snapshot.mode === 'READ_ONLY') return

  const fields = {
    mode: snapshot.mode,
    reason: snapshot.reason,
    source: snapshot.source,
    subscriptionStatus: snapshot.subscriptionStatus ?? 'NONE',
  }

  if (snapshot.mode === 'READ_ONLY')
    throw new HttpError(403, 'PRODUCT_ACCESS_READ_ONLY', 'errors.productAccessReadOnly', fields)
  throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked', fields)
}

export async function requireProductAccess(
  workspaceId: string,
  requirement: ProductAccessRequirement,
  authority: ProductAccessAuthority,
): Promise<EffectiveAccessSnapshot> {
  const snapshot = await resolveWorkspaceProductAccess(workspaceId, authority)
  assertProductAccess(snapshot, requirement)
  return snapshot
}

/**
 * Integration setup and repair must remain reachable until the first business integration is
 * actually activated; otherwise the product can deadlock before the TrialGrant exists. Once the
 * server-owned onboarding state reaches `activated`, integration reads/writes obey the same
 * commercial authority as every other product surface.
 *
 * Callers must resolve session, active membership, RBAC and active workspace before invoking this
 * helper. Missing onboarding authority/state is treated as unavailable rather than as free access.
 */
export async function requireIntegrationProductAccess(
  workspaceId: string,
  requirement: ProductAccessRequirement,
  authority: ProductAccessAuthority,
): Promise<EffectiveAccessSnapshot | null> {
  if (!authority.onboarding)
    throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')

  const onboarding = await authority.onboarding.getWorkspaceOnboarding(workspaceId)
  if (!onboarding)
    throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')

  if (onboarding.stage !== 'activated') return null
  return requireProductAccess(workspaceId, requirement, authority)
}
