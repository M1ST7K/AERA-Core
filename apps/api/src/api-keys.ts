import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type {
  WorkspaceApiKey,
  WorkspaceApiKeyPublic,
  WorkspaceApiKeyScope,
  WorkspaceApiKeyStore,
} from '@aera/db'

const VERSION = 'sha256-v1' as const
const PREFIX = 'aera_live_'
export const API_KEY_SCOPES: readonly WorkspaceApiKeyScope[] = [
  'metrics.read',
  'funnel.read',
  'signals.read',
  'ask.read',
]
const ALLOWED = new Set<WorkspaceApiKeyScope>(API_KEY_SCOPES)

export type CreatedWorkspaceApiKey = WorkspaceApiKeyPublic & { secret: string }

export function digestApiKeySecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

export function safeDigestEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex')
  const b = Buffer.from(right, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class WorkspaceApiKeyService {
  constructor(
    private readonly store: WorkspaceApiKeyStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(input: {
    workspaceId: string
    name: string
    scopes: WorkspaceApiKeyScope[]
    createdBy: string
  }): Promise<CreatedWorkspaceApiKey> {
    const name = input.name.trim()
    if (name.length < 1 || name.length > 80) throw new Error('INVALID_API_KEY_NAME')
    const scopes = [...new Set(input.scopes)]
    if (
      scopes.length < 1 ||
      scopes.length > API_KEY_SCOPES.length ||
      scopes.some((scope) => !ALLOWED.has(scope))
    )
      throw new Error('INVALID_API_KEY_SCOPE')

    const secret = `${PREFIX}${randomBytes(32).toString('base64url')}`
    const digest = digestApiKeySecret(secret)
    const createdAt = this.now().toISOString()
    const key: WorkspaceApiKey = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      name,
      prefix: secret.slice(0, PREFIX.length + 8),
      digestVersion: VERSION,
      secretDigest: digest,
      scopes,
      createdBy: input.createdBy,
      createdAt,
      lastUsedAt: null,
      revokedAt: null,
    }
    await this.store.insert(key)
    const { secretDigest: _secretDigest, ...visible } = key
    return { ...visible, secret }
  }

  list(workspaceId: string): Promise<WorkspaceApiKeyPublic[]> {
    return this.store.list(workspaceId)
  }

  async authenticate(
    secret: string,
    requiredScope?: WorkspaceApiKeyScope,
  ): Promise<WorkspaceApiKey | null> {
    if (!secret.startsWith(PREFIX) || secret.length > 160) return null
    const digest = digestApiKeySecret(secret)
    const key = await this.store.findActiveByDigest(digest)
    if (
      !key ||
      !safeDigestEqual(key.secretDigest, digest) ||
      (requiredScope !== undefined && !key.scopes.includes(requiredScope))
    )
      return null
    await this.store.touchUsed(key.id, this.now().toISOString())
    return key
  }

  revoke(workspaceId: string, id: string): Promise<boolean> {
    return this.store.revoke(workspaceId, id, this.now().toISOString())
  }
}
