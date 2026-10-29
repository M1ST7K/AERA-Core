import { and, desc, eq, isNull } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { workspaceApiKeys, type WorkspaceApiKeyScope } from './access-schema'

export type WorkspaceApiKey = {
  id: string
  workspaceId: string
  name: string
  prefix: string
  digestVersion: 'sha256-v1'
  secretDigest: string
  scopes: WorkspaceApiKeyScope[]
  createdBy: string
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

export type WorkspaceApiKeyPublic = Omit<WorkspaceApiKey, 'secretDigest'>

export interface WorkspaceApiKeyStore {
  insert(key: WorkspaceApiKey): Promise<void>
  list(workspaceId: string): Promise<WorkspaceApiKeyPublic[]>
  findActiveByDigest(secretDigest: string): Promise<WorkspaceApiKey | null>
  touchUsed(id: string, usedAt: string): Promise<void>
  revoke(workspaceId: string, id: string, revokedAt: string): Promise<boolean>
}

const publicKey = ({
  secretDigest: _secretDigest,
  ...key
}: WorkspaceApiKey): WorkspaceApiKeyPublic => key

export class MemoryWorkspaceApiKeyStore implements WorkspaceApiKeyStore {
  private readonly keys = new Map<string, WorkspaceApiKey>()

  async insert(key: WorkspaceApiKey): Promise<void> {
    if ([...this.keys.values()].some((item) => item.secretDigest === key.secretDigest))
      throw new Error('api key digest already exists')
    this.keys.set(key.id, structuredClone(key))
  }

  async list(workspaceId: string): Promise<WorkspaceApiKeyPublic[]> {
    return [...this.keys.values()]
      .filter((key) => key.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((key) => structuredClone(publicKey(key)))
  }

  async findActiveByDigest(secretDigest: string): Promise<WorkspaceApiKey | null> {
    const key = [...this.keys.values()].find(
      (item) => item.secretDigest === secretDigest && item.revokedAt === null,
    )
    return key ? structuredClone(key) : null
  }

  async touchUsed(id: string, usedAt: string): Promise<void> {
    const key = this.keys.get(id)
    if (key && key.revokedAt === null) this.keys.set(id, { ...key, lastUsedAt: usedAt })
  }

  async revoke(workspaceId: string, id: string, revokedAt: string): Promise<boolean> {
    const key = this.keys.get(id)
    if (!key || key.workspaceId !== workspaceId || key.revokedAt !== null) return false
    this.keys.set(id, { ...key, revokedAt })
    return true
  }
}

export class PostgresWorkspaceApiKeyStore implements WorkspaceApiKeyStore {
  constructor(private readonly db: AeraDatabase) {}

  async insert(key: WorkspaceApiKey): Promise<void> {
    await this.db.insert(workspaceApiKeys).values(key)
  }

  async list(workspaceId: string): Promise<WorkspaceApiKeyPublic[]> {
    const rows = await this.db
      .select()
      .from(workspaceApiKeys)
      .where(eq(workspaceApiKeys.workspaceId, workspaceId))
      .orderBy(desc(workspaceApiKeys.createdAt))
    return rows.map((row) => publicKey(row as WorkspaceApiKey))
  }

  async findActiveByDigest(secretDigest: string): Promise<WorkspaceApiKey | null> {
    const [row] = await this.db
      .select()
      .from(workspaceApiKeys)
      .where(
        and(eq(workspaceApiKeys.secretDigest, secretDigest), isNull(workspaceApiKeys.revokedAt)),
      )
      .limit(1)
    return row ? (row as WorkspaceApiKey) : null
  }

  async touchUsed(id: string, usedAt: string): Promise<void> {
    await this.db
      .update(workspaceApiKeys)
      .set({ lastUsedAt: usedAt })
      .where(and(eq(workspaceApiKeys.id, id), isNull(workspaceApiKeys.revokedAt)))
  }

  async revoke(workspaceId: string, id: string, revokedAt: string): Promise<boolean> {
    const rows = await this.db
      .update(workspaceApiKeys)
      .set({ revokedAt })
      .where(
        and(
          eq(workspaceApiKeys.workspaceId, workspaceId),
          eq(workspaceApiKeys.id, id),
          isNull(workspaceApiKeys.revokedAt),
        ),
      )
      .returning({ id: workspaceApiKeys.id })
    return rows.length === 1
  }
}
