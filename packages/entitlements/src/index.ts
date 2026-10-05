import {
  BOOLEAN_ENTITLEMENT_KEYS,
  NUMBER_ENTITLEMENT_KEYS,
  SAFE_ENTITLEMENT_DEFAULTS,
  legacyWorkspaceEntitlements,
  type AccessMode,
  type AccessModeInput,
  type BooleanEntitlementKey,
  type EffectiveEntitlements,
  type EntitlementGrant,
  type EntitlementKey,
  type EntitlementSourceType,
  type NumberEntitlementKey,
  type SubscriptionStatus,
  type TrialStatus,
  type Workspace,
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

export type EntitlementsChangedEvent = {
  type: 'ENTITLEMENTS_CHANGED'
  workspaceId: string
  grantId: string
  key: EntitlementKey
  sourceType: EntitlementSourceType
  sourceId: string
  mutation: 'UPSERT' | 'EXPIRE'
  at: string
}

export function entitlementChangeEvent(
  grant: Pick<EntitlementGrant, 'id' | 'workspaceId' | 'key' | 'sourceType' | 'sourceId'>,
  mutation: EntitlementsChangedEvent['mutation'],
  at: string,
): EntitlementsChangedEvent {
  return {
    type: 'ENTITLEMENTS_CHANGED',
    workspaceId: grant.workspaceId,
    grantId: grant.id,
    key: grant.key,
    sourceType: grant.sourceType,
    sourceId: grant.sourceId,
    mutation,
    at,
  }
}

export function grantIsActive(grant: EntitlementGrant, at: Date): boolean {
  const time = at.getTime()
  return (
    time >= Date.parse(grant.startsAt) && (grant.endsAt === null || time < Date.parse(grant.endsAt))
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
    (typeof grant.value !== 'number' ||
      !Number.isFinite(grant.value) ||
      !Number.isInteger(grant.value) ||
      grant.value < 0)
  )
    throw new Error(`Numeric entitlement ${grant.key} requires a non-negative number`)
}

export function can(entitlements: EffectiveEntitlements, key: BooleanEntitlementKey): boolean {
  return entitlements[key]
}

export function limit(entitlements: EffectiveEntitlements, key: NumberEntitlementKey): number {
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
  if (mode !== 'FULL') throw new EntitlementDeniedError('accessMode', 'WRITE_ACCESS_REQUIRED')
}

export class ManualEntitlementReductionError extends Error {
  constructor() {
    super('Manual entitlement grants cannot reduce active manual authority')
    this.name = 'ManualEntitlementReductionError'
  }
}

export interface EntitlementRepository {
  listGrants(workspaceId: string): Promise<EntitlementGrant[]>
  saveGrant(grant: EntitlementGrant): Promise<void>
  expireGrant(id: string, workspaceId: string, endsAt: string): Promise<void>
}

export type EntitlementSnapshot = {
  accessMode: AccessMode
  values: EffectiveEntitlements
}

export class EntitlementService {
  constructor(private readonly repo: EntitlementRepository) {}

  async grantManual(input: {
    id: string
    workspaceId: string
    key: EntitlementKey
    value: boolean | number
    sourceId: string
    startsAt: string
    endsAt: string
    createdAt: string
  }): Promise<EntitlementGrant> {
    const starts = Date.parse(input.startsAt)
    const ends = Date.parse(input.endsAt)
    if (!Number.isFinite(starts) || !Number.isFinite(ends) || ends <= starts)
      throw new Error('Manual entitlement interval is invalid')
    const grant: EntitlementGrant = {
      ...input,
      sourceType: 'MANUAL',
    }
    assertGrantValue(grant)
    await this.repo.saveGrant(grant)
    return grant
  }

  async expireGrant(id: string, workspaceId: string, endsAt: string): Promise<void> {
    await this.repo.expireGrant(id, workspaceId, endsAt)
  }

  async resolveValues(workspace: Workspace, at: Date): Promise<EffectiveEntitlements> {
    const grants = await this.repo.listGrants(workspace.id)
    return resolveEntitlements(grants, at, legacyWorkspaceEntitlements(workspace.entitlements))
      .values
  }

  async resolve(input: {
    workspace: Workspace
    trialStatus: TrialStatus
    subscriptionStatus: SubscriptionStatus | null
    at: Date
  }): Promise<EntitlementSnapshot> {
    return {
      accessMode: resolveAccessMode({
        workspaceStatus: input.workspace.status ?? 'active',
        trialStatus: input.trialStatus,
        subscriptionStatus: input.subscriptionStatus,
        commerciallyExempt: input.workspace.isDemo,
      }),
      values: await this.resolveValues(input.workspace, input.at),
    }
  }
}

function grantStateChanged(existing: EntitlementGrant | undefined, next: EntitlementGrant): boolean {
  return (
    existing === undefined ||
    existing.value !== next.value ||
    existing.startsAt !== next.startsAt ||
    existing.endsAt !== next.endsAt
  )
}

function sameGrantSource(a: EntitlementGrant, b: EntitlementGrant): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.key === b.key &&
    a.sourceType === b.sourceType &&
    a.sourceId === b.sourceId
  )
}

export class MemoryEntitlementRepository implements EntitlementRepository {
  private readonly grants = new Map<string, EntitlementGrant>()
  readonly events: EntitlementsChangedEvent[] = []

  constructor(private readonly now: () => Date = () => new Date()) {}

  async listGrants(workspaceId: string): Promise<EntitlementGrant[]> {
    return [...this.grants.values()]
      .filter((grant) => grant.workspaceId === workspaceId)
      .map((grant) => structuredClone(grant))
  }

  async saveGrant(grant: EntitlementGrant): Promise<void> {
    const existingById = this.grants.get(grant.id)
    if (existingById && !sameGrantSource(existingById, grant))
      throw new Error('Entitlement grant identity mutation rejected')

    const existingBySource = [...this.grants.values()].find((candidate) =>
      sameGrantSource(candidate, grant),
    )
    const existing = existingById ?? existingBySource
    const persisted: EntitlementGrant = existing
      ? { ...grant, id: existing.id, createdAt: existing.createdAt }
      : grant

    if (grant.sourceType === 'MANUAL') {
      const at = new Date(grant.startsAt)
      const manual = [...this.grants.values()].filter(
        (candidate) =>
          candidate.workspaceId === grant.workspaceId &&
          candidate.key === grant.key &&
          candidate.sourceType === 'MANUAL',
      )
      const active = manual.filter((candidate) => grantIsActive(candidate, at))
      if (
        manual.some(
          (candidate) =>
            candidate.sourceId !== grant.sourceId &&
            Date.parse(candidate.startsAt) >= Date.parse(grant.startsAt),
        ) ||
        (typeof grant.value === 'boolean' &&
          grant.value === false &&
          active.some((candidate) => candidate.value === true)) ||
        (typeof grant.value === 'number' &&
          active.some(
            (candidate) => typeof candidate.value === 'number' && candidate.value > grant.value,
          ))
      )
        throw new ManualEntitlementReductionError()
    }

    const changed = grantStateChanged(existing, persisted)
    if (existing && existing.id !== persisted.id) this.grants.delete(existing.id)
    this.grants.set(persisted.id, structuredClone(persisted))
    if (changed)
      this.events.push(entitlementChangeEvent(persisted, 'UPSERT', this.now().toISOString()))
  }

  async expireGrant(id: string, workspaceId: string, endsAt: string): Promise<void> {
    const existing = this.grants.get(id)
    if (!existing) return
    if (existing.workspaceId !== workspaceId)
      throw new Error('Entitlement grant expiry outside workspace rejected')
    if (existing.endsAt === endsAt) return
    this.grants.set(id, { ...existing, endsAt })
    this.events.push(entitlementChangeEvent(existing, 'EXPIRE', this.now().toISOString()))
  }
}
