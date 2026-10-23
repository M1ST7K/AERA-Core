import type { WorkspaceRole } from './authorization'

/**
 * Record-level access for workspace objects (CRM records, custom objects, datasets).
 *
 * Workspace permissions (`authorization.ts`) say which areas of the product a role can open.
 * Record access says, per object type and action, how many records a member reaches:
 * every record, records of their teams, only their own, or none. The API evaluates it on the
 * server for every read and write; the cabinet only displays the result.
 */

export const RECORD_ACTIONS = ['read', 'create', 'update', 'delete', 'export'] as const
export type RecordAction = (typeof RECORD_ACTIONS)[number]

/** Ordered from widest to narrowest. */
export const ACCESS_SCOPES = ['all', 'team', 'own', 'none'] as const
export type AccessScope = (typeof ACCESS_SCOPES)[number]

/** Built-in record objects. Custom objects use `custom:<key>`. */
export const SYSTEM_RECORD_OBJECTS = ['contact', 'company', 'deal', 'task', 'note'] as const
export type SystemRecordObject = (typeof SYSTEM_RECORD_OBJECTS)[number]
export type CustomRecordObject = `custom:${string}`
export type RecordObjectType = SystemRecordObject | CustomRecordObject

const CUSTOM_OBJECT_KEY = /^custom:[a-z][a-z0-9_]{1,39}$/

export function isRecordObjectType(value: string): value is RecordObjectType {
  return (
    (SYSTEM_RECORD_OBJECTS as readonly string[]).includes(value) || CUSTOM_OBJECT_KEY.test(value)
  )
}

/** `*` is the default for every object type that has no line of its own. */
export type ObjectGrantKey = RecordObjectType | '*'
export type ObjectGrant = Record<RecordAction, AccessScope>
export type AccessGrants = Partial<Record<ObjectGrantKey, ObjectGrant>>

export type AccessTeam = {
  id: string
  workspaceId: string
  name: string
  memberUserIds: string[]
  createdAt: string
  updatedAt: string
}

/** A named set of record grants, assigned to admins and members. Owners are never limited. */
export type RecordPermissionSet = {
  id: string
  workspaceId: string
  name: string
  description: string
  grants: AccessGrants
  createdAt: string
  updatedAt: string
}

export type AccessAssignment = {
  workspaceId: string
  userId: string
  permissionSetId: string
  assignedBy: string
  assignedAt: string
}

const grant = (
  read: AccessScope,
  create: AccessScope,
  update: AccessScope,
  del: AccessScope,
  exp: AccessScope,
): ObjectGrant => ({ read, create, update, delete: del, export: exp })

/**
 * What a role reaches without a permission set. Members see every record and change their own;
 * export of records is an explicit grant, so it is off for members by default.
 */
export const ROLE_DEFAULT_GRANTS: Readonly<Record<WorkspaceRole, ObjectGrant>> = {
  owner: grant('all', 'all', 'all', 'all', 'all'),
  admin: grant('all', 'all', 'all', 'all', 'all'),
  member: grant('all', 'own', 'own', 'own', 'none'),
}

export type AccessActor = {
  userId: string
  role: WorkspaceRole
  /** Teams the actor belongs to in this workspace. */
  teamIds: readonly string[]
  /** The assigned permission set, or null for the role default. */
  permissionSet: RecordPermissionSet | null
}

export type ScopeSource = 'owner' | 'role_default' | 'permission_set'

export type ResolvedScope = {
  scope: AccessScope
  source: ScopeSource
  /** The permission set that decided it, when one did. */
  permissionSetId: string | null
  /** Which line of the set applied: the object's own line or the `*` default. */
  grantKey: ObjectGrantKey | null
}

export function resolveScope(
  actor: AccessActor,
  objectType: RecordObjectType,
  action: RecordAction,
): ResolvedScope {
  if (actor.role === 'owner')
    return { scope: 'all', source: 'owner', permissionSetId: null, grantKey: null }
  const set = actor.permissionSet
  if (set) {
    const own = set.grants[objectType]
    if (own)
      return {
        scope: own[action],
        source: 'permission_set',
        permissionSetId: set.id,
        grantKey: objectType,
      }
    const fallback = set.grants['*']
    if (fallback)
      return {
        scope: fallback[action],
        source: 'permission_set',
        permissionSetId: set.id,
        grantKey: '*',
      }
  }
  return {
    scope: ROLE_DEFAULT_GRANTS[actor.role][action],
    source: 'role_default',
    permissionSetId: null,
    grantKey: null,
  }
}

/** The record facts access depends on. A record with no owner belongs to nobody's "own". */
export type AccessRecord = { ownerId: string | null; teamId: string | null }

export type TeamDirectory = {
  /** Users who share at least one team with the actor (the actor included). */
  teammateIds: readonly string[]
}

export type AccessDecision =
  | { allowed: true; resolved: ResolvedScope }
  | {
      allowed: false
      resolved: ResolvedScope
      reason: 'SCOPE_NONE' | 'NOT_OWNER' | 'NOT_IN_TEAM'
    }

export function decideRecordAccess(
  actor: AccessActor,
  objectType: RecordObjectType,
  action: RecordAction,
  record: AccessRecord,
  teams: TeamDirectory,
): AccessDecision {
  const resolved = resolveScope(actor, objectType, action)
  switch (resolved.scope) {
    case 'all':
      return { allowed: true, resolved }
    case 'none':
      return { allowed: false, resolved, reason: 'SCOPE_NONE' }
    case 'own':
      return record.ownerId === actor.userId
        ? { allowed: true, resolved }
        : { allowed: false, resolved, reason: 'NOT_OWNER' }
    case 'team': {
      const inTeam =
        record.ownerId === actor.userId ||
        (record.teamId !== null && actor.teamIds.includes(record.teamId)) ||
        (record.ownerId !== null && teams.teammateIds.includes(record.ownerId))
      return inTeam
        ? { allowed: true, resolved }
        : { allowed: false, resolved, reason: 'NOT_IN_TEAM' }
    }
  }
}

/**
 * The server-side filter a list endpoint applies before pagination, so counts and pages never
 * include records the actor cannot read.
 */
export type RecordListFilter =
  { kind: 'all' } | { kind: 'none' } | { kind: 'owned_by'; ownerIds: string[]; teamIds: string[] }

export function recordListFilter(
  actor: AccessActor,
  objectType: RecordObjectType,
  teams: TeamDirectory,
  action: RecordAction = 'read',
): RecordListFilter {
  const { scope } = resolveScope(actor, objectType, action)
  if (scope === 'all') return { kind: 'all' }
  if (scope === 'none') return { kind: 'none' }
  if (scope === 'own') return { kind: 'owned_by', ownerIds: [actor.userId], teamIds: [] }
  const ownerIds = [...new Set([actor.userId, ...teams.teammateIds])].sort()
  return { kind: 'owned_by', ownerIds, teamIds: [...actor.teamIds].sort() }
}

export function matchesRecordListFilter(filter: RecordListFilter, record: AccessRecord): boolean {
  if (filter.kind === 'all') return true
  if (filter.kind === 'none') return false
  return (
    (record.ownerId !== null && filter.ownerIds.includes(record.ownerId)) ||
    (record.teamId !== null && filter.teamIds.includes(record.teamId))
  )
}

export function teammatesOf(userId: string, teams: readonly AccessTeam[]): TeamDirectory {
  const ids = new Set<string>([userId])
  for (const team of teams)
    if (team.memberUserIds.includes(userId)) for (const id of team.memberUserIds) ids.add(id)
  return { teammateIds: [...ids].sort() }
}

export const PERMISSION_SET_LIMITS = {
  maxSets: 30,
  maxTeams: 50,
  maxTeamMembers: 200,
  maxNameLength: 60,
  maxDescriptionLength: 240,
  maxGrantLines: 41,
} as const

export type GrantValidationIssue = { field: string; code: 'INVALID' | 'UNSUPPORTED' | 'REQUIRED' }

/**
 * Validates grants from an untrusted body. Every object line must state all five actions so a
 * set never silently inherits something its author did not see. A narrower read than write
 * would let people change records they cannot open, so writes are capped by read.
 */
export function parseAccessGrants(
  value: unknown,
): { ok: true; grants: AccessGrants } | { ok: false; issues: GrantValidationIssue[] } {
  const issues: GrantValidationIssue[] = []
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, issues: [{ field: 'grants', code: 'INVALID' }] }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return { ok: false, issues: [{ field: 'grants', code: 'REQUIRED' }] }
  if (entries.length > PERMISSION_SET_LIMITS.maxGrantLines)
    return { ok: false, issues: [{ field: 'grants', code: 'INVALID' }] }
  const grants: AccessGrants = {}
  for (const [key, raw] of entries) {
    const field = `grants.${key}`
    if (key !== '*' && !isRecordObjectType(key)) {
      issues.push({ field, code: 'UNSUPPORTED' })
      continue
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push({ field, code: 'INVALID' })
      continue
    }
    const line = raw as Record<string, unknown>
    const extra = Object.keys(line).filter(
      (k) => !(RECORD_ACTIONS as readonly string[]).includes(k),
    )
    if (extra.length > 0) issues.push({ field, code: 'UNSUPPORTED' })
    const parsed = {} as ObjectGrant
    let complete = true
    for (const action of RECORD_ACTIONS) {
      const scope = line[action]
      if (typeof scope !== 'string' || !(ACCESS_SCOPES as readonly string[]).includes(scope)) {
        issues.push({
          field: `${field}.${action}`,
          code: scope === undefined ? 'REQUIRED' : 'INVALID',
        })
        complete = false
        continue
      }
      parsed[action] = scope as AccessScope
    }
    if (!complete) continue
    for (const action of ['update', 'delete', 'export'] as const)
      if (scopeRank(parsed[action]) < scopeRank(parsed.read))
        issues.push({ field: `${field}.${action}`, code: 'INVALID' })
    grants[key as ObjectGrantKey] = parsed
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, grants }
}

/** 0 is the widest scope; a larger rank reaches fewer records. */
export function scopeRank(scope: AccessScope): number {
  return ACCESS_SCOPES.indexOf(scope)
}

export type AccessExplanation = {
  userId: string
  objectType: RecordObjectType
  action: RecordAction
  resolved: ResolvedScope
  /** Who in the workspace reaches every record for this action, so a denied member knows whom to ask. */
  grantedToAllBy: Array<
    { kind: 'role'; role: WorkspaceRole } | { kind: 'permission_set'; id: string; name: string }
  >
}

export function explainAccess(
  actor: AccessActor,
  objectType: RecordObjectType,
  action: RecordAction,
  permissionSets: readonly RecordPermissionSet[],
): AccessExplanation {
  const grantedToAllBy: AccessExplanation['grantedToAllBy'] = []
  for (const role of ['owner', 'admin', 'member'] as const)
    if (ROLE_DEFAULT_GRANTS[role][action] === 'all') grantedToAllBy.push({ kind: 'role', role })
  for (const set of permissionSets) {
    const line = set.grants[objectType] ?? set.grants['*']
    if (line?.[action] === 'all')
      grantedToAllBy.push({ kind: 'permission_set', id: set.id, name: set.name })
  }
  return {
    userId: actor.userId,
    objectType,
    action,
    resolved: resolveScope(actor, objectType, action),
    grantedToAllBy,
  }
}
