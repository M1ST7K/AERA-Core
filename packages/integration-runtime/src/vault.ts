import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { ConnectorCredentials } from '@aera/connector-sdk'
import type { StoredConnectorCredential, WorkspaceRepository } from '@aera/ingestion'

export type EncryptedCredential = StoredConnectorCredential

/** A production credentials key: exactly 32 bytes, base64-encoded. */
export function isValidCredentialsKey(value: string): boolean {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').length === 32
}

/**
 * AES-256-GCM credential vault (blueprint §58).
 *
 * Ciphertext is persisted by the tenant repository; the encryption key comes from the
 * environment/KMS and is never stored alongside the ciphertext. Workspace + connection ids
 * are bound as AAD so a ciphertext cannot be replayed into another tenant.
 */
export class CredentialVault {
  private readonly key: Buffer
  private readonly keyVersion: number

  constructor(options: { keyBase64?: string; keyVersion?: number } = {}) {
    this.key = options.keyBase64 ? Buffer.from(options.keyBase64, 'base64') : randomBytes(32)
    if (this.key.length !== 32) throw new Error('Credential key must be 32 bytes')
    this.keyVersion = options.keyVersion ?? 1
  }

  /**
   * Encrypts credentials in memory. The result is ciphertext only; the key never leaves this
   * process. Persistence is the caller's responsibility.
   */
  seal(
    ref: { workspaceId: string; connectionId: string; providerKey: string },
    credentials: ConnectorCredentials,
    at: string,
    previous?: StoredConnectorCredential | null,
  ): StoredConnectorCredential {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(`${ref.workspaceId}:${ref.connectionId}`))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(credentials), 'utf8'),
      cipher.final(),
    ])
    return {
      ...ref,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      keyVersion: this.keyVersion,
      createdAt: previous?.createdAt ?? at,
      rotatedAt: previous ? at : null,
      expiresAt: previous?.expiresAt ?? null,
    }
  }

  async put(
    repo: WorkspaceRepository,
    ref: { workspaceId: string; connectionId: string; providerKey: string },
    credentials: ConnectorCredentials,
    at: string,
  ): Promise<void> {
    this.assertWorkspace(repo, ref.workspaceId)
    const previous = await repo.getCredential(ref.connectionId)
    await repo.saveCredential(this.seal(ref, credentials, at, previous))
  }

  async get(
    repo: WorkspaceRepository,
    ref: { workspaceId: string; connectionId: string },
  ): Promise<ConnectorCredentials> {
    this.assertWorkspace(repo, ref.workspaceId)
    const item = await repo.getCredential(ref.connectionId)
    if (!item) throw new Error('No credentials for connection')
    return this.unseal(item)
  }

  /** Unseal an independently persisted, tenant/AAD-bound encrypted payload. */
  unseal(item: StoredConnectorCredential): ConnectorCredentials {
    if (item.keyVersion !== this.keyVersion)
      throw new Error('Unsupported credential key version')
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(item.iv, 'base64'))
    decipher.setAAD(Buffer.from(`${item.workspaceId}:${item.connectionId}`))
    decipher.setAuthTag(Buffer.from(item.tag, 'base64'))
    const plain = Buffer.concat([
      decipher.update(Buffer.from(item.ciphertext, 'base64')),
      decipher.final(),
    ])
    return JSON.parse(plain.toString('utf8')) as ConnectorCredentials
  }

  async delete(
    repo: WorkspaceRepository,
    ref: { workspaceId: string; connectionId: string },
  ): Promise<void> {
    this.assertWorkspace(repo, ref.workspaceId)
    await repo.deleteCredential(ref.connectionId)
  }

  /** Exposed for storage adapters/tests; contains ciphertext only. */
  async raw(
    repo: WorkspaceRepository,
    ref: { workspaceId: string; connectionId: string },
  ): Promise<EncryptedCredential | undefined> {
    this.assertWorkspace(repo, ref.workspaceId)
    return repo.getCredential(ref.connectionId)
  }

  private assertWorkspace(repo: WorkspaceRepository, workspaceId: string): void {
    if (repo.workspaceId !== workspaceId)
      throw new Error('Cross-workspace credential access rejected')
  }
}
