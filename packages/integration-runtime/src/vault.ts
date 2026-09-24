import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { ConnectorCredentials } from '@aera/connector-sdk'

export type EncryptedCredential = {
  workspaceId: string
  connectionId: string
  providerKey: string
  iv: string
  tag: string
  ciphertext: string
  keyVersion: number
  createdAt: string
  rotatedAt: string | null
  expiresAt: string | null
}

/**
 * AES-256-GCM credential vault (blueprint §58). The key comes from the environment/KMS and is
 * never stored alongside the ciphertext. Workspace + connection ids are bound as AAD so a
 * ciphertext cannot be replayed into another tenant's connection.
 */
export class CredentialVault {
  private readonly key: Buffer
  private readonly keyVersion: number
  private readonly items = new Map<string, EncryptedCredential>()

  constructor(options: { keyBase64?: string; keyVersion?: number } = {}) {
    this.key = options.keyBase64 ? Buffer.from(options.keyBase64, 'base64') : randomBytes(32)
    if (this.key.length !== 32) throw new Error('Credential key must be 32 bytes')
    this.keyVersion = options.keyVersion ?? 1
  }

  put(
    ref: { workspaceId: string; connectionId: string; providerKey: string },
    credentials: ConnectorCredentials,
    at: string,
  ): void {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(`${ref.workspaceId}:${ref.connectionId}`))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(credentials), 'utf8'),
      cipher.final(),
    ])
    const previous = this.items.get(this.id(ref))
    this.items.set(this.id(ref), {
      ...ref,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      keyVersion: this.keyVersion,
      createdAt: previous?.createdAt ?? at,
      rotatedAt: previous ? at : null,
      expiresAt: null,
    })
  }

  get(ref: { workspaceId: string; connectionId: string }): ConnectorCredentials {
    const item = this.items.get(this.id(ref))
    if (!item) throw new Error('No credentials for connection')
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(item.iv, 'base64'))
    decipher.setAAD(Buffer.from(`${ref.workspaceId}:${ref.connectionId}`))
    decipher.setAuthTag(Buffer.from(item.tag, 'base64'))
    const plain = Buffer.concat([
      decipher.update(Buffer.from(item.ciphertext, 'base64')),
      decipher.final(),
    ])
    return JSON.parse(plain.toString('utf8')) as ConnectorCredentials
  }

  delete(ref: { workspaceId: string; connectionId: string }): void {
    this.items.delete(this.id(ref))
  }

  /** Exposed for storage adapters/tests; contains ciphertext only. */
  raw(ref: { workspaceId: string; connectionId: string }): EncryptedCredential | undefined {
    const item = this.items.get(this.id(ref))
    return item ? { ...item } : undefined
  }

  private id(ref: { workspaceId: string; connectionId: string }) {
    return `${ref.workspaceId}:${ref.connectionId}`
  }
}
