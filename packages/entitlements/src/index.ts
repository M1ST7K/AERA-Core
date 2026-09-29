import {
  BOOLEAN_ENTITLEMENT_KEYS,
  NUMBER_ENTITLEMENT_KEYS,
  SAFE_ENTITLEMENT_DEFAULTS,
  type AccessMode,
  type AccessModeInput,
  type BooleanEntitlementKey,
  type EffectiveEntitlements,
  type EntitlementGrant,
  type EntitlementKey,
  type EntitlementSourceType,
  type NumberEntitlementKey,
} from '@aera/domain'

const SOURCE_PRIORITY: Record<EntitlementSourceType, number> = {
  TRIAL: 10,
  PLAN: 20,
  ADDON: 30,
  PROMOTION: 40,
  ENTERPRISE_AGREEMENT: 50,
  MANUAL: 60,
}

export type EffectiveEntitlementResolution = {
  values: EffectiveEntitlements
  winners: Partial<Record<EntitlementKey, EntitlementGrant>>
}

export function grantIsActive(grant: EntitlementGrant, at: Date): boolean {
  const time = at.getTime()
  return (
    time >= Date.parse(grant.startsAt) &&
    (grant.endsAt === null || time < Date.parse(grant.endsAt))
  )
}

export function resolveEntitlements(
  grants: readonly EntitlementGrant[],
  at: Date,
  fallback: EffectiveEntitlements = SAFE_ENTITLEMENT_DEFAULTS,
): EffectiveEntitlementResolution {
  const values: EffectiveEntitlements = { ...fallback }
  const winners: Partial<Record<EntitlementKey, EntitlementGrant>> = {}

  for (const grant of grants.filter((candidate) => grantIsActive(candidate, at))) {
    const current = winners[grant.key]
    if (!current || compareGrantAuthority(grant, current) > 0) {
      assertGrantValue(grant)
      winners[grant.key] = grant
      ;(values as Record<EntitlementKey, boolean | number>)[grant.key] = grant.value
    }
  }

  return { values, winners }
}

function compareGrantAuthority(a: EntitlementGrant, b: EntitlementGrant): number {
  const source = SOURCE_PRIORITY[a.sourceType] - SOURCE_PRIORITY[b.sourceType]
  if (source !== 0) return source
  const starts = Date.parse(a.startsAt) - Date.parse(b.startsAt)
  if (starts !== 0) return starts
  return a.id.localeCompare(b.id)
}

function assertGrantValue(grant: EntitlementGrant): void {
  if (
    (BOOLEAN_ENTITLEMENT_KEYS as readonly string[]).includes(grant.key) &&
    typeof grant.value !== 'boolean'
  )
    throw new Error(`Boolean entitlement ${grant.key} requires a boolean value`)
  if (
    (NUMBER_ENTITLEMENT_KEYS as readonly string[]).includes(grant.key) &&
    (typeof grant.value !== 'number' || !Number.isFinite(grant.value) || grant.value < 0)
  )
    throw new Error(`Numeric entitlement ${grant.key} requires a non-negative number`)
}

export function can(
  entitlements: EffectiveEntitlements,
  key: BooleanEntitlementKey,
): boolean {
  return entitlements[key]
}

export function limit(
  entitlements: EffectiveEntitlements,
  key: NumberEntitlementKey,
): number {
  return entitlements[key]
}

export function resolveAccessMode(input: AccessModeInput): AccessMode {
  if (input.workspaceStatus !== 'active') return 'BLOCKED'
  if (input.commerciallyExempt) return 'FULL'

  if (
    input.subscriptionStatus === 'ACTIVE' ||
    input.subscriptionStatus === 'PAST_DUE' ||
    input.subscriptionStatus === 'GRACE_PERIOD' ||
    input.trialStatus === 'TRIALING'
  )
    return 'FULL'

  if (
    input.subscriptionStatus === 'CANCELED' ||
    input.subscriptionStatus === 'EXPIRED' ||
    input.trialStatus === 'EXPIRED'
  )
    return 'READ_ONLY'

  return 'BLOCKED'
}

export class EntitlementDeniedError extends Error {
  constructor(
    readonly key: EntitlementKey | 'accessMode',
    readonly code: 'ENTITLEMENT_REQUIRED' | 'LIMIT_EXCEEDED' | 'WRITE_ACCESS_REQUIRED',
  ) {
    super(`${code}: ${key}`)
    this.name = 'EntitlementDeniedError'
  }
}

export function requireEnabled(
  entitlements: EffectiveEntitlements,
  key: BooleanEntitlementKey,
): void {
  if (!can(entitlements, key)) throw new EntitlementDeniedError(key, 'ENTITLEMENT_REQUIRED')
}

export function requireWithinLimit(
  entitlements: EffectiveEntitlements,
  key: NumberEntitlementKey,
  current: number,
  increment = 1,
): void {
  if (current + increment > limit(entitlements, key))
    throw new EntitlementDeniedError(key, 'LIMIT_EXCEEDED')
}

export function requireWriteAccess(mode: AccessMode): void {
  if (mode !== 'FULL')
    throw new EntitlementDeniedError('accessMode', 'WRITE_ACCESS_REQUIRED')
}
