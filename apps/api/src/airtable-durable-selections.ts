import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { SealedAirtableSelection, TenantStore } from '@aera/ingestion'
import type { CredentialVault } from '@aera/integration-runtime'
import {
  AIRTABLE_SELECTION_TTL_MS,
  createAirtableBatchPacer,
  type AirtableTable,
  type PendingAirtableGrant,
} from './airtable-discovery'

type PersistedGrant = Omit<
  PendingAirtableGrant,
  'expiresAt' | 'reservedBy' | 'reservationKey' | 'paceProbe'
>

const SESSION_ID = /^[A-Za-z0-9_-]{32}$/
const PROVIDER = 'airtable-selection'
/** A crashed HTTP request can be reclaimed; stale owners are fenced from finalizing. */
export const AIRTABLE_SELECTION_LEASE_MS = 5 * 60_000

/**
 * Cross-instance OAuth bridge: the browser holds a random 192-bit ID, PostgreSQL
 * sees only its SHA-256 hash and AES-256-GCM ciphertext. The user, workspace,
 * expiry and lease identity are verified on every operation.
 */
export class DurableAirtableSelections {
  constructor(
    private readonly store: Pick<
      TenantStore,
      'createAirtableSelection' | 'getAirtableSelection' | 'updateAirtableSelection' |
      'claimAirtableSelection' | 'renewAirtableSelection' | 'finishAirtableSelection'
    >,
    private readonly vault: CredentialVault,
  ) {}

  private hash(id: string): string | null {
    return SESSION_ID.test(id) ? createHash('sha256').update(id).digest('hex') : null
  }

  private ref(hash: string, workspaceId: string) {
    return { workspaceId, connectionId: 'airtable-selection:' + hash, providerKey: PROVIDER }
  }

  private seal(hash: string, grant: PersistedGrant, at: Date) {
    return this.vault.seal(
      this.ref(hash, grant.workspaceId),
      { payload: JSON.stringify(grant) },
      at.toISOString(),
    )
  }

  private decode(row: SealedAirtableSelection): PendingAirtableGrant {
    const ref = this.ref(row.selectionHash, row.workspaceId)
    if (
      row.sealed.workspaceId !== ref.workspaceId ||
      row.sealed.connectionId !== ref.connectionId ||
      row.sealed.providerKey !== ref.providerKey
    ) throw new Error('Airtable selection ciphertext binding invalid')
    const secret = this.vault.unseal(row.sealed)
    if (typeof secret['payload'] !== 'string')
      throw new Error('Airtable selection payload invalid')
    const decoded: unknown = JSON.parse(secret['payload'])
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
      throw new Error('Airtable selection payload invalid')
    const grant = decoded as PersistedGrant
    if (
      grant.workspaceId !== row.workspaceId ||
      grant.userId !== row.userId ||
      typeof grant.sharedOauthGrantId !== 'string' ||
      !/^ag_[0-9a-f-]{36}$/.test(grant.sharedOauthGrantId) ||
      !Array.isArray(grant.bases) ||
      !grant.tables || typeof grant.tables !== 'object' ||
      !grant.credentials || typeof grant.credentials !== 'object' ||
      !Array.isArray(grant.grantedScopes)
    ) throw new Error('Airtable selection claims invalid')
    return {
      ...grant,
      expiresAt: Date.parse(row.expiresAt),
      ...(row.reservationKey
        ? { reservedBy: row.userId, reservationKey: row.reservationKey }
        : {}),
      // The distributed PostgreSQL per-base request gate is authoritative.
      paceProbe: createAirtableBatchPacer(),
    }
  }

  async create(
    grant: Omit<
      PendingAirtableGrant,
      'tables' | 'expiresAt' | 'reservedBy' | 'reservationKey' |
      'sharedOauthGrantId' | 'paceProbe'
    >,
    now: Date,
  ) {
    const selectionId = randomBytes(24).toString('base64url')
    const hash = this.hash(selectionId)!
    const expiresAt = new Date(now.getTime() + AIRTABLE_SELECTION_TTL_MS)
    const payload: PersistedGrant = {
      ...grant,
      sharedOauthGrantId: 'ag_' + randomUUID(),
      tables: {},
    }
    const created = await this.store.createAirtableSelection({
      selectionHash: hash,
      workspaceId: grant.workspaceId,
      userId: grant.userId,
      sealed: this.seal(hash, payload, now),
      version: 1,
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
      reservationKey: null,
      reservedUntil: null,
    }, now)
    if (!created) throw new Error('AIRTABLE_SELECTION_CAPACITY')
    return { selectionId, expiresAt: expiresAt.toISOString() }
  }

  async peek(id: string, userId: string, now: Date): Promise<PendingAirtableGrant | null> {
    const hash = this.hash(id)
    if (!hash) return null
    const row = await this.store.getAirtableSelection(hash, userId, now)
    return row ? this.decode(row) : null
  }

  async rememberTables(
    id: string, userId: string, baseId: string, tables: AirtableTable[], now: Date,
  ) {
    const hash = this.hash(id)
    if (!hash) return false
    // Version-fenced retries preserve simultaneous different-base discoveries.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await this.store.getAirtableSelection(hash, userId, now)
      if (!row || (row.reservationKey && Date.parse(row.reservedUntil!) > now.getTime()))
        return false
      const grant = this.decode(row)
      if (!grant.bases.some((base) => base.id === baseId)) return false
      const payload: PersistedGrant = {
        workspaceId: grant.workspaceId,
        userId: grant.userId,
        ...(grant.reconnectId ? { reconnectId: grant.reconnectId } : {}),
        ...(grant.attemptId ? { attemptId: grant.attemptId } : {}),
        credentials: grant.credentials,
        grantedScopes: grant.grantedScopes,
        bases: grant.bases,
        sharedOauthGrantId: grant.sharedOauthGrantId,
        tables: { ...grant.tables, [baseId]: tables },
      }
      if (await this.store.updateAirtableSelection(
        hash, userId, row.version, this.seal(hash, payload, now), now,
      )) return true
    }
    return false
  }

  private async reserveValidated(
    id: string,
    userId: string,
    now: Date,
    valid: (grant: PendingAirtableGrant) => boolean,
  ): Promise<PendingAirtableGrant | null> {
    const hash = this.hash(id)
    if (!hash) return null
    const current = await this.store.getAirtableSelection(hash, userId, now)
    if (
      !current ||
      (current.reservationKey && Date.parse(current.reservedUntil!) > now.getTime()) ||
      !valid(this.decode(current))
    ) return null
    const key = randomBytes(24).toString('base64url')
    const claimed = await this.store.claimAirtableSelection(
      hash, userId, key, new Date(now.getTime() + AIRTABLE_SELECTION_LEASE_MS), now,
    )
    if (!claimed) return null
    const grant = this.decode(claimed)
    // The cache may have changed between the initial read and atomic claim.
    if (valid(grant)) return grant
    await this.store.finishAirtableSelection(hash, userId, key, false)
    return null
  }

  async reserve(id: string, userId: string, baseId: string, tableId: string, now: Date) {
    return this.reserveValidated(id, userId, now, (grant) =>
      grant.bases.some((base) => base.id === baseId) &&
      Boolean(grant.tables[baseId]?.some((table) => table.id === tableId)))
  }

  async reserveBatch(
    id: string, userId: string,
    tables: readonly { baseId: string; tableId: string }[], now: Date,
  ) {
    if (tables.length < 1 || tables.length > 20) return null
    return this.reserveValidated(id, userId, now, (grant) => {
      const seen = new Set<string>()
      for (const { baseId, tableId } of tables) {
        const key = baseId + ':' + tableId
        if (
          seen.has(key) ||
          !grant.bases.some((base) => base.id === baseId) ||
          !grant.tables[baseId]?.some((table) => table.id === tableId)
        ) return false
        seen.add(key)
      }
      return true
    })
  }

  /** Refresh the fencing lease between provider reads; never extend consent TTL. */
  async renewLease(id: string, userId: string, key: string | undefined, now: Date) {
    const hash = this.hash(id)
    return Boolean(hash && key && await this.store.renewAirtableSelection(
      hash, userId, key, new Date(now.getTime() + AIRTABLE_SELECTION_LEASE_MS), now,
    ))
  }

  async commit(id: string, userId: string, key?: string) {
    const hash = this.hash(id)
    return Boolean(hash && key &&
      await this.store.finishAirtableSelection(hash, userId, key, true))
  }

  async release(id: string, userId: string, connectedAt?: Date, key?: string) {
    const hash = this.hash(id)
    return Boolean(hash && key &&
      await this.store.finishAirtableSelection(
        hash, userId, key, false,
        connectedAt && Number.isFinite(connectedAt.getTime())
          ? new Date(connectedAt.getTime() + AIRTABLE_SELECTION_TTL_MS)
          : undefined,
      ))
  }
}
