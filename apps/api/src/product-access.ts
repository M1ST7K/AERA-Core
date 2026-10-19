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
  /** Kept for source compatibility; Revenue Control access no longer reads TrialGrant/onboarding. */
  onboarding?: OnboardingReader
  now?: () => Date
}

/** HTTP safe reads consume the read authority; every other method is a product mutation. */
export function productAccessRequirementForMethod(method: string): ProductAccessRequirement {
  const normalized = method.toUpperCase()
  return normalized === 'GET' || normalized === 'HEAD' || normalized === 'OPTIONS'
    ? 'read'
    : 'write'
}

/**
 * Resolves the server-owned paid + no-card free access projection. Historical TrialGrant rows are
 * intentionally not consulted. Callers must perform tenant/RBAC/workspace authorization first.
 */
export async function resolveWorkspaceProductAccess(
  workspaceId: string,
  authority: ProductAccessAuthority,
): Promise<EffectiveAccessSnapshot> {
  if (!authority.billing)
    throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')

  const subscription = await authority.billing.getSubscriptionAccess(workspaceId)
  return resolveEffectiveAccess({
    ...(subscription ? { subscription } : {}),
    now: (authority.now ?? (() => new Date()))(),
  })
}

/**
 * Product-data reads accept FULL and the reserved future READ_ONLY mode. Product writes accept
 * FULL only. BLOCKED remains part of the stable protocol for explicit future policies, but the
 * Revenue Control commercial resolver currently falls back to FREE_ACCESS instead of blocking.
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
