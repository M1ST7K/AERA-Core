import { and, desc, eq, gt, isNull, or } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import {
  mcpOauthAuthorizations,
  mcpOauthClients,
  mcpOauthGrants,
  type WorkspaceApiKeyScope,
} from './access-schema'

export type McpOAuthClient = {
  id: string
  name: string
  redirectUris: string[]
  createdAt: string
}

export type McpOAuthAuthorization = {
  id: string
  clientId: string
  redirectUri: string
  state: string | null
  codeChallenge: string
  requestedScopes: WorkspaceApiKeyScope[]
  resource: string | null
  createdAt: string
  expiresAt: string
  decision: 'approved' | 'denied' | null
  decidedAt: string | null
  userId: string | null
  workspaceId: string | null
  scopes: WorkspaceApiKeyScope[] | null
  codeDigest: string | null
  codeExpiresAt: string | null
  codeUsedAt: string | null
  grantId: string | null
}

export type McpOAuthDecision =
  | { decision: 'denied'; decidedAt: string; userId: string }
  | {
      decision: 'approved'
      decidedAt: string
      userId: string
      workspaceId: string
      scopes: WorkspaceApiKeyScope[]
      codeDigest: string
      codeExpiresAt: string
    }

export type McpOAuthGrant = {
  id: string
  clientId: string
  workspaceId: string
  userId: string
  scopes: WorkspaceApiKeyScope[]
  resource: string | null
  accessDigest: string
  accessExpiresAt: string
  refreshDigest: string
  refreshExpiresAt: string
  previousRefreshDigest: string | null
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

export type McpOAuthGrantPublic = {
  id: string
  clientId: string
  clientName: string
  workspaceId: string
  userId: string
  scopes: WorkspaceApiKeyScope[]
  createdAt: string
  lastUsedAt: string | null
}

export type McpOAuthRotation = {
  accessDigest: string
  accessExpiresAt: string
  refreshDigest: string
  refreshExpiresAt: string
  scopes: WorkspaceApiKeyScope[]
}

export interface McpOAuthStore {
  insertClient(client: McpOAuthClient): Promise<void>
  getClient(id: string): Promise<McpOAuthClient | null>
  insertAuthorization(request: McpOAuthAuthorization): Promise<void>
  getAuthorization(id: string): Promise<McpOAuthAuthorization | null>
  /** Records the decision once, only while the request is still pending and unexpired. */
  decideAuthorization(id: string, decision: McpOAuthDecision): Promise<boolean>
  findAuthorizationByCode(codeDigest: string): Promise<McpOAuthAuthorization | null>
  /** Marks a code used exactly once; a second caller gets `false`. */
  consumeCode(id: string, usedAt: string, grantId: string): Promise<boolean>
  insertGrant(grant: McpOAuthGrant): Promise<void>
  findActiveGrantByAccess(accessDigest: string, at: string): Promise<McpOAuthGrant | null>
  /** Finds the grant by its current or its just-rotated refresh token (for reuse detection). */
  findGrantByRefresh(
    refreshDigest: string,
  ): Promise<{ grant: McpOAuthGrant; current: boolean } | null>
  rotateGrant(id: string, expectedRefreshDigest: string, next: McpOAuthRotation): Promise<boolean>
  touchGrant(id: string, usedAt: string): Promise<void>
  revokeGrant(id: string, revokedAt: string): Promise<boolean>
  revokeWorkspaceGrant(workspaceId: string, id: string, revokedAt: string): Promise<boolean>
  listActiveGrants(workspaceId: string): Promise<McpOAuthGrantPublic[]>
}

const clone = <T>(value: T): T => structuredClone(value)

/** Postgres returns `2026-11-04 10:00:00+00`; the service compares ISO strings, so normalize. */
const iso = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString()

function clientRow(row: McpOAuthClient): McpOAuthClient {
  return { ...row, createdAt: iso(row.createdAt)! }
}

function authorizationRow(row: McpOAuthAuthorization): McpOAuthAuthorization {
  return {
    ...row,
    createdAt: iso(row.createdAt)!,
    expiresAt: iso(row.expiresAt)!,
    decidedAt: iso(row.decidedAt),
    codeExpiresAt: iso(row.codeExpiresAt),
    codeUsedAt: iso(row.codeUsedAt),
  }
}

function grantRow(row: McpOAuthGrant): McpOAuthGrant {
  return {
    ...row,
    accessExpiresAt: iso(row.accessExpiresAt)!,
    refreshExpiresAt: iso(row.refreshExpiresAt)!,
    createdAt: iso(row.createdAt)!,
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
  }
}

export class MemoryMcpOAuthStore implements McpOAuthStore {
  private readonly clients = new Map<string, McpOAuthClient>()
  private readonly requests = new Map<string, McpOAuthAuthorization>()
  private readonly grants = new Map<string, McpOAuthGrant>()

  async insertClient(client: McpOAuthClient): Promise<void> {
    this.clients.set(client.id, clone(client))
  }

  async getClient(id: string): Promise<McpOAuthClient | null> {
    const client = this.clients.get(id)
    return client ? clone(client) : null
  }

  async insertAuthorization(request: McpOAuthAuthorization): Promise<void> {
    this.requests.set(request.id, clone(request))
  }

  async getAuthorization(id: string): Promise<McpOAuthAuthorization | null> {
    const request = this.requests.get(id)
    return request ? clone(request) : null
  }

  async decideAuthorization(id: string, decision: McpOAuthDecision): Promise<boolean> {
    const request = this.requests.get(id)
    if (!request || request.decision !== null || request.expiresAt <= decision.decidedAt)
      return false
    this.requests.set(id, { ...request, ...clone(decision) })
    return true
  }

  async findAuthorizationByCode(codeDigest: string): Promise<McpOAuthAuthorization | null> {
    const request = [...this.requests.values()].find((item) => item.codeDigest === codeDigest)
    return request ? clone(request) : null
  }

  async consumeCode(id: string, usedAt: string, grantId: string): Promise<boolean> {
    const request = this.requests.get(id)
    if (!request || request.codeUsedAt !== null) return false
    this.requests.set(id, { ...request, codeUsedAt: usedAt, grantId })
    return true
  }

  async insertGrant(grant: McpOAuthGrant): Promise<void> {
    this.grants.set(grant.id, clone(grant))
  }

  async findActiveGrantByAccess(accessDigest: string, at: string): Promise<McpOAuthGrant | null> {
    const grant = [...this.grants.values()].find(
      (item) =>
        item.accessDigest === accessDigest && item.revokedAt === null && item.accessExpiresAt > at,
    )
    return grant ? clone(grant) : null
  }

  async findGrantByRefresh(
    refreshDigest: string,
  ): Promise<{ grant: McpOAuthGrant; current: boolean } | null> {
    for (const grant of this.grants.values()) {
      if (grant.refreshDigest === refreshDigest) return { grant: clone(grant), current: true }
      if (grant.previousRefreshDigest === refreshDigest)
        return { grant: clone(grant), current: false }
    }
    return null
  }

  async rotateGrant(
    id: string,
    expectedRefreshDigest: string,
    next: McpOAuthRotation,
  ): Promise<boolean> {
    const grant = this.grants.get(id)
    if (!grant || grant.revokedAt !== null || grant.refreshDigest !== expectedRefreshDigest)
      return false
    this.grants.set(id, { ...grant, ...clone(next), previousRefreshDigest: expectedRefreshDigest })
    return true
  }

  async touchGrant(id: string, usedAt: string): Promise<void> {
    const grant = this.grants.get(id)
    if (grant && grant.revokedAt === null) this.grants.set(id, { ...grant, lastUsedAt: usedAt })
  }

  async revokeGrant(id: string, revokedAt: string): Promise<boolean> {
    const grant = this.grants.get(id)
    if (!grant || grant.revokedAt !== null) return false
    this.grants.set(id, { ...grant, revokedAt })
    return true
  }

  async revokeWorkspaceGrant(workspaceId: string, id: string, revokedAt: string): Promise<boolean> {
    const grant = this.grants.get(id)
    if (!grant || grant.workspaceId !== workspaceId) return false
    return this.revokeGrant(id, revokedAt)
  }

  async listActiveGrants(workspaceId: string): Promise<McpOAuthGrantPublic[]> {
    return [...this.grants.values()]
      .filter((grant) => grant.workspaceId === workspaceId && grant.revokedAt === null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((grant) => ({
        id: grant.id,
        clientId: grant.clientId,
        clientName: this.clients.get(grant.clientId)?.name ?? '',
        workspaceId: grant.workspaceId,
        userId: grant.userId,
        scopes: [...grant.scopes],
        createdAt: grant.createdAt,
        lastUsedAt: grant.lastUsedAt,
      }))
  }
}

export class DrizzleMcpOAuthStore implements McpOAuthStore {
  constructor(private readonly db: AeraDatabase) {}

  async insertClient(client: McpOAuthClient): Promise<void> {
    await this.db.insert(mcpOauthClients).values(client)
  }

  async getClient(id: string): Promise<McpOAuthClient | null> {
    const [row] = await this.db
      .select()
      .from(mcpOauthClients)
      .where(eq(mcpOauthClients.id, id))
      .limit(1)
    return row ? clientRow(row as McpOAuthClient) : null
  }

  async insertAuthorization(request: McpOAuthAuthorization): Promise<void> {
    await this.db.insert(mcpOauthAuthorizations).values(request)
  }

  async getAuthorization(id: string): Promise<McpOAuthAuthorization | null> {
    const [row] = await this.db
      .select()
      .from(mcpOauthAuthorizations)
      .where(eq(mcpOauthAuthorizations.id, id))
      .limit(1)
    return row ? authorizationRow(row as McpOAuthAuthorization) : null
  }

  async decideAuthorization(id: string, decision: McpOAuthDecision): Promise<boolean> {
    const rows = await this.db
      .update(mcpOauthAuthorizations)
      .set(decision)
      .where(
        and(
          eq(mcpOauthAuthorizations.id, id),
          isNull(mcpOauthAuthorizations.decision),
          gt(mcpOauthAuthorizations.expiresAt, decision.decidedAt),
        ),
      )
      .returning({ id: mcpOauthAuthorizations.id })
    return rows.length === 1
  }

  async findAuthorizationByCode(codeDigest: string): Promise<McpOAuthAuthorization | null> {
    const [row] = await this.db
      .select()
      .from(mcpOauthAuthorizations)
      .where(eq(mcpOauthAuthorizations.codeDigest, codeDigest))
      .limit(1)
    return row ? authorizationRow(row as McpOAuthAuthorization) : null
  }

  async consumeCode(id: string, usedAt: string, grantId: string): Promise<boolean> {
    const rows = await this.db
      .update(mcpOauthAuthorizations)
      .set({ codeUsedAt: usedAt, grantId })
      .where(and(eq(mcpOauthAuthorizations.id, id), isNull(mcpOauthAuthorizations.codeUsedAt)))
      .returning({ id: mcpOauthAuthorizations.id })
    return rows.length === 1
  }

  async insertGrant(grant: McpOAuthGrant): Promise<void> {
    await this.db.insert(mcpOauthGrants).values(grant)
  }

  async findActiveGrantByAccess(accessDigest: string, at: string): Promise<McpOAuthGrant | null> {
    const [row] = await this.db
      .select()
      .from(mcpOauthGrants)
      .where(
        and(
          eq(mcpOauthGrants.accessDigest, accessDigest),
          isNull(mcpOauthGrants.revokedAt),
          gt(mcpOauthGrants.accessExpiresAt, at),
        ),
      )
      .limit(1)
    return row ? grantRow(row as McpOAuthGrant) : null
  }

  async findGrantByRefresh(
    refreshDigest: string,
  ): Promise<{ grant: McpOAuthGrant; current: boolean } | null> {
    const [row] = await this.db
      .select()
      .from(mcpOauthGrants)
      .where(
        or(
          eq(mcpOauthGrants.refreshDigest, refreshDigest),
          eq(mcpOauthGrants.previousRefreshDigest, refreshDigest),
        ),
      )
      .limit(1)
    if (!row) return null
    const grant = grantRow(row as McpOAuthGrant)
    return { grant, current: grant.refreshDigest === refreshDigest }
  }

  async rotateGrant(
    id: string,
    expectedRefreshDigest: string,
    next: McpOAuthRotation,
  ): Promise<boolean> {
    const rows = await this.db
      .update(mcpOauthGrants)
      .set({ ...next, previousRefreshDigest: expectedRefreshDigest })
      .where(
        and(
          eq(mcpOauthGrants.id, id),
          eq(mcpOauthGrants.refreshDigest, expectedRefreshDigest),
          isNull(mcpOauthGrants.revokedAt),
        ),
      )
      .returning({ id: mcpOauthGrants.id })
    return rows.length === 1
  }

  async touchGrant(id: string, usedAt: string): Promise<void> {
    await this.db
      .update(mcpOauthGrants)
      .set({ lastUsedAt: usedAt })
      .where(and(eq(mcpOauthGrants.id, id), isNull(mcpOauthGrants.revokedAt)))
  }

  async revokeGrant(id: string, revokedAt: string): Promise<boolean> {
    const rows = await this.db
      .update(mcpOauthGrants)
      .set({ revokedAt })
      .where(and(eq(mcpOauthGrants.id, id), isNull(mcpOauthGrants.revokedAt)))
      .returning({ id: mcpOauthGrants.id })
    return rows.length === 1
  }

  async revokeWorkspaceGrant(workspaceId: string, id: string, revokedAt: string): Promise<boolean> {
    const rows = await this.db
      .update(mcpOauthGrants)
      .set({ revokedAt })
      .where(
        and(
          eq(mcpOauthGrants.workspaceId, workspaceId),
          eq(mcpOauthGrants.id, id),
          isNull(mcpOauthGrants.revokedAt),
        ),
      )
      .returning({ id: mcpOauthGrants.id })
    return rows.length === 1
  }

  async listActiveGrants(workspaceId: string): Promise<McpOAuthGrantPublic[]> {
    const rows = await this.db
      .select({
        id: mcpOauthGrants.id,
        clientId: mcpOauthGrants.clientId,
        clientName: mcpOauthClients.name,
        workspaceId: mcpOauthGrants.workspaceId,
        userId: mcpOauthGrants.userId,
        scopes: mcpOauthGrants.scopes,
        createdAt: mcpOauthGrants.createdAt,
        lastUsedAt: mcpOauthGrants.lastUsedAt,
      })
      .from(mcpOauthGrants)
      .innerJoin(mcpOauthClients, eq(mcpOauthClients.id, mcpOauthGrants.clientId))
      .where(and(eq(mcpOauthGrants.workspaceId, workspaceId), isNull(mcpOauthGrants.revokedAt)))
      .orderBy(desc(mcpOauthGrants.createdAt))
    return rows.map((row) => ({
      ...(row as McpOAuthGrantPublic),
      createdAt: iso(row.createdAt)!,
      lastUsedAt: iso(row.lastUsedAt),
    }))
  }
}
