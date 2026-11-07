import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, like, lt, lte, or } from 'drizzle-orm'
import { connections, moyskladReadConsents, moyskladReadObjects, moyskladReadProgress } from './schema'
import type { AeraDatabase } from './store'

export type MoyskladReadIdentity = { workspaceId: string; connectionId: string }

/** Owner-granted archival coverage: metadata/counts only, never raw source values or token rights. */
export type ConsentedArchiveCoverage = {
  connectionId: string
  approvedAt: string
  expiresAt: string
  collections: Array<{
    key: string
    state: string
    storedCount: number
    reportedTotal: number | null
    checkedAt: string | null
    complete: false
  }>
  /** Nested document positions are included in the encrypted-row count, not in source totals. */
  positionDocuments: number
  positionRows: number
  storedRows: number
  complete: false
}

export type MoyskladEncryptedIdentity = MoyskladReadIdentity & {
  collection: string
  providerId: string
}

/** Independent AES-256-GCM domain key; AAD prevents record swaps within one tenant. */
export class MoyskladReadCipher {
  private readonly key: Buffer
  constructor(credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('MoySklad read store needs a stable 32-byte KMS key')
    this.key = createHmac('sha256', root).update('aera:moysklad:read-store:v1').digest()
  }
  seal(id: MoyskladEncryptedIdentity, value: Record<string, unknown>) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(JSON.stringify([id.workspaceId, id.connectionId, id.collection, id.providerId])))
    const plaintext = Buffer.from(JSON.stringify(value))
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return {
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      payloadHash: createHash('sha256').update(plaintext).digest('hex'),
    }
  }
  open(id: MoyskladEncryptedIdentity, sealed: {
    iv: string
    authTag: string
    ciphertext: string
    payloadHash: string
  }): Record<string, unknown> {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(sealed.iv, 'base64'))
    decipher.setAAD(Buffer.from(JSON.stringify([id.workspaceId, id.connectionId, id.collection, id.providerId])))
    decipher.setAuthTag(Buffer.from(sealed.authTag, 'base64'))
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final(),
    ])
    if (createHash('sha256').update(decrypted).digest('hex') !== sealed.payloadHash)
      throw new Error('MoySklad encrypted record integrity check failed')
    const value: unknown = JSON.parse(decrypted.toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('MoySklad encrypted payload shape changed')
    return value as Record<string, unknown>
  }
}

export type MoyskladReadPage = MoyskladReadIdentity & {
  collection: string
  expectedOffset: number
  nextOffset: number | null
  reportedTotal: number | null
  checkedAt: string
  /** Timestamp AFTER provider GET; expiry must be evaluated at actual commit time. */
  committedAt?: string
  /** Pins the owner grant across a slow HTTP read and concurrent re-consent. */
  consentApprovedAt?: string
  rows: Array<{ id: string; value: Record<string, unknown> }>
}

/**
 * Position pages inherit ONLY their specific parent document's consent.
 * Compound archive keys are internally constructed from a validated UUID, never provider
 * URLs or client-supplied arbitrary storage collections.
 */
const ARCHIVE_POSITION_SCOPE =
  /^positions:([a-z][a-z0-9]{1,39}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const SIMPLE_ARCHIVE_COLLECTION = /^[a-z][a-z0-9]{1,39}$/

/** Keep in sync with the fixed read-only positions allowlist in connector-presets. */
const POSITION_DOCUMENT_COLLECTIONS = new Set([
  'customerorder', 'purchaseorder', 'demand', 'supply', 'invoiceout', 'invoicein',
  'salesreturn', 'purchasereturn', 'retaildemand', 'retailsalesreturn',
  'move', 'enter', 'loss', 'inventory', 'pricelist',
  'internalorder', 'commissionreportin', 'commissionreportout', 'processingorder',
])

export function moyskladArchiveConsentCollection(key: string): string | null {
  const positions = ARCHIVE_POSITION_SCOPE.exec(key)
  if (positions) return positions[1]!
  return SIMPLE_ARCHIVE_COLLECTION.test(key) ? key : null
}

export function moyskladArchivePositionsKey(collection: string, documentId: string): string | null {
  if (!SIMPLE_ARCHIVE_COLLECTION.test(collection) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(documentId))
    return null
  return `positions:${collection}:${documentId.toLowerCase()}`
}

function validPage(page: MoyskladReadPage): boolean {
  return Boolean(
    page.workspaceId && page.connectionId &&
    moyskladArchiveConsentCollection(page.collection) !== null &&
    page.rows.length <= 100 &&
    Number.isInteger(page.expectedOffset) && page.expectedOffset >= 0 &&
    (page.nextOffset === null ||
      (Number.isInteger(page.nextOffset) && page.nextOffset > page.expectedOffset)) &&
    (page.reportedTotal === null ||
      (Number.isInteger(page.reportedTotal) && page.reportedTotal >= 0)) &&
    Number.isFinite(Date.parse(page.checkedAt)) &&
    (page.committedAt === undefined || (
      Number.isFinite(Date.parse(page.committedAt)) &&
      Date.parse(page.committedAt) >= Date.parse(page.checkedAt)
    )) &&
    (page.consentApprovedAt === undefined ||
      Number.isFinite(Date.parse(page.consentApprovedAt))) &&
    page.rows.every((row) => row.id.length > 0 && row.id.length <= 256 &&
      row.value && typeof row.value === 'object' && !Array.isArray(row.value) &&
      row.value['id'] === row.id) &&
    new Set(page.rows.map((row) => row.id)).size === page.rows.length,
  )
}

/**
 * This store is infrastructure only: a worker/provider reader must verify source
 * shape, read-only rights, explicit owner's consent and retention/scope policy first.
 * No automatic ingestion, no data exposure to LLM/MCP, no provider writes.
 */
export class DrizzleMoyskladReadStore {
  constructor(private readonly db: AeraDatabase, private readonly cipher: MoyskladReadCipher) {}

  /**
   * Bounded consent-aware read-only inventory for ASK. This never decrypts a document,
   * exports PII, or mistakes an exhausted scan for verified completeness.
   * Caller MUST independently authenticate the owner and verify workspace permissions.
   */
  async grantedCoverage(input: MoyskladReadIdentity & { at: string }): Promise<ConsentedArchiveCoverage | null> {
    if (!Number.isFinite(Date.parse(input.at))) throw new Error('Invalid archive coverage time')
    const condition = and(
      eq(moyskladReadConsents.workspaceId, input.workspaceId),
      eq(moyskladReadConsents.connectionId, input.connectionId),
      eq(moyskladReadConsents.enabled, true),
      isNull(moyskladReadConsents.revokedAt),
      gt(moyskladReadConsents.expiresAt, input.at),
    )
    const [consent] = await this.db.select().from(moyskladReadConsents)
      .where(condition).limit(1)
    if (!consent) return null
    const [progress, stored] = await Promise.all([
      this.db.select({
        collection: moyskladReadProgress.collection,
        state: moyskladReadProgress.state,
        reportedTotal: moyskladReadProgress.reportedTotal,
        checkedAt: moyskladReadProgress.checkedAt,
      }).from(moyskladReadProgress).where(and(
        eq(moyskladReadProgress.workspaceId, input.workspaceId),
        eq(moyskladReadProgress.connectionId, input.connectionId),
      )),
      this.db.select({
        collection: moyskladReadObjects.collection,
        rows: count(),
      }).from(moyskladReadObjects).where(and(
        eq(moyskladReadObjects.workspaceId, input.workspaceId),
        eq(moyskladReadObjects.connectionId, input.connectionId),
        isNull(moyskladReadObjects.deletedAt),
      )).groupBy(moyskladReadObjects.collection),
    ])
    // Recheck after both queries: a concurrently revoked or renewed grant must not
    // disclose even its counts, and a stale list cannot survive re-consent.
    const [stillCurrent] = await this.db.select({
      approvedAt: moyskladReadConsents.approvedAt,
      collections: moyskladReadConsents.collections,
    }).from(moyskladReadConsents).where(condition).limit(1)
    if (!stillCurrent || stillCurrent.approvedAt !== consent.approvedAt ||
        JSON.stringify(stillCurrent.collections) !== JSON.stringify(consent.collections)) return null
    const allowed = new Set(consent.collections)
    const checkpoints = new Map(progress.map((p) => [p.collection, p]))
    const counts = new Map(stored.map((r) => [r.collection, r.rows]))
    let positionDocuments = 0
    let positionRows = 0
    let storedRows = 0
    for (const [key, rows] of counts) {
      if (allowed.has(moyskladArchiveConsentCollection(key) ?? '')) {
        storedRows += rows
        if (key.startsWith('positions:')) positionRows += rows
      }
    }
    for (const page of progress) {
      if (page.collection.startsWith('positions:') &&
          allowed.has(moyskladArchiveConsentCollection(page.collection) ?? ''))
        positionDocuments += 1
    }
    return {
      connectionId: input.connectionId,
      approvedAt: consent.approvedAt,
      expiresAt: consent.expiresAt,
      collections: consent.collections.map((key) => ({
        key,
        state: checkpoints.get(key)?.state ?? 'not_started',
        storedCount: counts.get(key) ?? 0,
        reportedTotal: checkpoints.get(key)?.reportedTotal ?? null,
        checkedAt: checkpoints.get(key)?.checkedAt ?? null,
        complete: false as const,
      })),
      positionDocuments, positionRows, storedRows,
      complete: false as const,
    }
  }

  /** Only the server should call this after separate, authenticated owner consent. */
  async grant(input: MoyskladReadIdentity & {
    approvedBy: string
    approvedAt: string
    expiresAt: string
    collections: string[]
  }): Promise<void> {
    if (!input.approvedBy || input.collections.length === 0 ||
        new Set(input.collections).size !== input.collections.length ||
        input.collections.length > 100 ||
        input.collections.some((s) => !/^[a-z][a-z0-9]{1,39}$/.test(s)) ||
        !Number.isFinite(Date.parse(input.approvedAt)) ||
        !Number.isFinite(Date.parse(input.expiresAt)) ||
        Date.parse(input.expiresAt) <= Date.parse(input.approvedAt) ||
        Date.parse(input.expiresAt) - Date.parse(input.approvedAt) > 30 * 24 * 60 * 60_000)
      throw new Error('MoySklad read consent must be explicit, scoped and time-limited')
    // A connection id is never authority over another workspace or another provider.
    const [connection] = await this.db.select().from(connections).where(and(
      eq(connections.id, input.connectionId),
      eq(connections.workspaceId, input.workspaceId),
    )).limit(1)
    if (!connection || connection.providerKey !== 'rest-api' ||
        (connection.config as Record<string, unknown>)['template'] !== 'moysklad' ||
        connection.status === 'disconnected')
      throw new Error('MoySklad connection mismatch')
    // Re-consent creates a new read scope. Purge all old raw data and cursors within the
    // same transaction: narrowing permissions must never preserve records from a prior grant.
    await this.db.transaction(async (tx) => {
      await tx.insert(moyskladReadConsents).values({
        ...input, enabled: true, revokedAt: null,
      }).onConflictDoUpdate({
        target: [moyskladReadConsents.workspaceId, moyskladReadConsents.connectionId],
        set: { approvedBy: input.approvedBy, approvedAt: input.approvedAt,
          expiresAt: input.expiresAt, collections: input.collections,
          enabled: true, revokedAt: null },
      })
      await tx.delete(moyskladReadObjects).where(and(
        eq(moyskladReadObjects.workspaceId, input.workspaceId),
        eq(moyskladReadObjects.connectionId, input.connectionId),
      ))
      await tx.delete(moyskladReadProgress).where(and(
        eq(moyskladReadProgress.workspaceId, input.workspaceId),
        eq(moyskladReadProgress.connectionId, input.connectionId),
      ))
    })
  }

  /** Check consent BEFORE reading a vault secret or sending a provider request. */
  async isAuthorized(input: MoyskladReadIdentity & { collection: string; at: string }): Promise<boolean> {
    if (!Number.isFinite(Date.parse(input.at))) return false
    const [consent] = await this.db.select().from(moyskladReadConsents).where(and(
      eq(moyskladReadConsents.workspaceId, input.workspaceId),
      eq(moyskladReadConsents.connectionId, input.connectionId),
    )).limit(1)
    return Boolean(
      consent?.enabled && consent.revokedAt === null &&
      Date.parse(consent.expiresAt) > Date.parse(input.at) &&
      consent.collections.includes(moyskladArchiveConsentCollection(input.collection) ?? ''),
    )
  }

  /**
   * Return current owner grant version for a single selected read collection.
   * The caller must send it back to commitPage after GET to reject consent renewal races.
   * No actor details, collection list or encrypted records are returned.
   */
  async consentVersion(input: MoyskladReadIdentity & {
    collection: string; at: string
  }): Promise<string | null> {
    if (!Number.isFinite(Date.parse(input.at))) return null
    const [c] = await this.db.select().from(moyskladReadConsents).where(and(
      eq(moyskladReadConsents.workspaceId, input.workspaceId),
      eq(moyskladReadConsents.connectionId, input.connectionId),
      eq(moyskladReadConsents.enabled, true),
      gt(moyskladReadConsents.expiresAt, input.at),
    )).limit(1)
    return c && c.revokedAt === null &&
      c.collections.includes(moyskladArchiveConsentCollection(input.collection) ?? '')
        ? new Date(c.approvedAt).toISOString()
        : null
  }

  async commitPage(page: MoyskladReadPage): Promise<boolean> {
    if (!validPage(page)) throw new Error('Invalid MoySklad provider page')
    return this.db.transaction(async (tx) => {
      const [consent] = await tx.select().from(moyskladReadConsents)
        .where(and(
          eq(moyskladReadConsents.workspaceId, page.workspaceId),
          eq(moyskladReadConsents.connectionId, page.connectionId),
        )).for('update').limit(1)
      if (!consent || !consent.enabled || consent.revokedAt !== null ||
          (page.consentApprovedAt !== undefined &&
            Date.parse(consent.approvedAt) !== Date.parse(page.consentApprovedAt)) ||
          new Date(consent.expiresAt).getTime() <= Date.parse(page.committedAt ?? page.checkedAt) ||
          !consent.collections.includes(moyskladArchiveConsentCollection(page.collection) ?? '')) return false
      const [connection] = await tx.select().from(connections).where(and(
        eq(connections.id, page.connectionId),
        eq(connections.workspaceId, page.workspaceId),
      )).limit(1)
      if (!connection || connection.status === 'disconnected' ||
          connection.providerKey !== 'rest-api' ||
          (connection.config as Record<string, unknown>)['template'] !== 'moysklad')
        return false

      await tx.insert(moyskladReadProgress).values({
        workspaceId: page.workspaceId, connectionId: page.connectionId,
        collection: page.collection, nextOffset: 0, fetchedCount: 0,
        reportedTotal: null, state: 'not_started', checkedAt: page.checkedAt,
      }).onConflictDoNothing()
      const [progress] = await tx.select().from(moyskladReadProgress)
        .where(and(
          eq(moyskladReadProgress.workspaceId, page.workspaceId),
          eq(moyskladReadProgress.connectionId, page.connectionId),
          eq(moyskladReadProgress.collection, page.collection),
        )).for('update').limit(1)
      if (!progress || progress.nextOffset !== page.expectedOffset ||
          progress.state === 'page_exhausted_unverified' ||
          progress.state === 'provider_total_changed') return false
      const unstable = progress.reportedTotal !== null && page.reportedTotal !== null &&
        progress.reportedTotal !== page.reportedTotal
      for (const record of page.rows) {
        const id = { workspaceId: page.workspaceId, connectionId: page.connectionId,
          collection: page.collection, providerId: record.id }
        const sealed = this.cipher.seal(id, record.value)
        await tx.insert(moyskladReadObjects).values({
          ...id, ...sealed, seenAt: page.checkedAt, lastSeenPass: progress.pass, deletedAt: null,
        }).onConflictDoUpdate({
          target: [moyskladReadObjects.workspaceId, moyskladReadObjects.connectionId,
            moyskladReadObjects.collection, moyskladReadObjects.providerId],
          // A row seen again is current again, even if an earlier pass tombstoned it.
          set: { ...sealed, seenAt: page.checkedAt, lastSeenPass: progress.pass, deletedAt: null },
        })
      }
      // Schedule positions in the SAME transaction as the parent-page checkpoint.
      // A crash after fetching the parent must not permanently skip its line items.
      // Only fixed document types and strict provider UUIDs may generate nested work.
      if (POSITION_DOCUMENT_COLLECTIONS.has(page.collection)) {
        const nested = page.rows.flatMap((record) => {
          const key = moyskladArchivePositionsKey(page.collection, record.id)
          return key ? [{
            workspaceId: page.workspaceId, connectionId: page.connectionId,
            collection: key, nextOffset: 0, fetchedCount: 0, reportedTotal: null,
            state: 'not_started' as const, checkedAt: page.checkedAt,
          }] : []
        })
        if (nested.length)
          await tx.insert(moyskladReadProgress).values(nested).onConflictDoNothing()
      }
      const fetchedCount = progress.fetchedCount + page.rows.length
      const reportedTotal = page.reportedTotal ?? progress.reportedTotal
      const passStable = progress.passStable && !unstable
      // End of a full pass. Deletions are inferred ONLY from a pass in which the provider
      // total never moved and every reported row was read: offset paging over a changing
      // set can skip a row, and a skipped row must not be mistaken for a deleted one.
      let completion: Partial<typeof moyskladReadProgress.$inferInsert> = {}
      if (page.nextOffset === null) {
        let tombstoned: number | null = null
        if (passStable && reportedTotal !== null && fetchedCount >= reportedTotal) {
          const gone = await tx.update(moyskladReadObjects)
            .set({ deletedAt: page.checkedAt })
            .where(and(
              eq(moyskladReadObjects.workspaceId, page.workspaceId),
              eq(moyskladReadObjects.connectionId, page.connectionId),
              eq(moyskladReadObjects.collection, page.collection),
              lt(moyskladReadObjects.lastSeenPass, progress.pass),
              isNull(moyskladReadObjects.deletedAt),
            ))
            .returning({ providerId: moyskladReadObjects.providerId })
          tombstoned = gone.length
        }
        completion = {
          lastCompletedAt: page.checkedAt,
          lastCompletedCount: fetchedCount,
          lastTombstoned: tombstoned,
        }
      }
      await tx.update(moyskladReadProgress).set({
        nextOffset: page.nextOffset ?? page.expectedOffset + page.rows.length,
        fetchedCount,
        reportedTotal,
        passStable,
        ...completion,
        state: unstable ? 'provider_total_changed'
          : page.nextOffset === null ? 'page_exhausted_unverified' : 'partial',
        checkedAt: page.checkedAt,
      }).where(and(
        eq(moyskladReadProgress.workspaceId, page.workspaceId),
        eq(moyskladReadProgress.connectionId, page.connectionId),
        eq(moyskladReadProgress.collection, page.collection),
      ))
      return true
    })
  }

  /**
   * Enumerate consented, unfinished collection pages. This yields only workspace/connection
   * and allowlisted collection IDs; no raw values, credentials, names or employee records.
   * A worker must still recheck consent, workspace freeze and source before network access.
   */
  async listPendingPages(at: string, max = 4): Promise<Array<
    MoyskladReadIdentity & { collection: string; nextOffset: number; approvedAt: string }
  >> {
    if (!Number.isFinite(Date.parse(at)) || !Number.isInteger(max) || max < 1 || max > 8)
      throw new Error('Invalid MoySklad archive pending-page query')
    const allowed = await this.db.select().from(moyskladReadConsents)
      .where(and(
        eq(moyskladReadConsents.enabled, true),
        gt(moyskladReadConsents.expiresAt, at),
      ))
      .orderBy(asc(moyskladReadConsents.approvedAt))
      .limit(128)
    const pending: Array<MoyskladReadIdentity & {
      collection: string; nextOffset: number; approvedAt: string
    }> = []
    for (const consent of allowed) {
      const progress = await this.db.select({
        collection: moyskladReadProgress.collection,
        nextOffset: moyskladReadProgress.nextOffset,
        state: moyskladReadProgress.state,
      }).from(moyskladReadProgress)
        .where(and(
          eq(moyskladReadProgress.workspaceId, consent.workspaceId),
          eq(moyskladReadProgress.connectionId, consent.connectionId),
        ))
      const known = new Map(progress.map((row) => [row.collection, row]))
      for (const collection of consent.collections) {
        // Never schedule nested positions as a base collection; their parent controls scope.
        if (!/^[a-z][a-z0-9]{1,39}$/.test(collection)) continue
        const checkpoint = known.get(collection)
        if (checkpoint &&
          checkpoint.state !== 'partial' && checkpoint.state !== 'not_started') continue
        pending.push({
          workspaceId: consent.workspaceId, connectionId: consent.connectionId,
          collection, nextOffset: checkpoint?.nextOffset ?? 0,
          approvedAt: new Date(consent.approvedAt).toISOString(),
        })
      }
    }
    // Newer/older tenants both progress without exhausting one tenant's entire archive first.
    return pending.slice(0, max)
  }

  /**
   * Fair bounded cursor window, unlike legacy listPendingPages which always picks the
   * oldest 128 grants. Every call advances even if all grants in this window are finished,
   * denied or paused. No source record data, credentials or employee PII leave this method.
   */
  async pendingPageWindow(
    at: string,
    max: number,
    after?: MoyskladReadIdentity,
    rotation = 0,
  ): Promise<{
    pages: Array<MoyskladReadIdentity & {
      collection: string; nextOffset: number; approvedAt: string
    }>
    nextAfter: MoyskladReadIdentity | null
  }> {
    if (!Number.isFinite(Date.parse(at)) ||
        !Number.isInteger(max) || max < 1 || max > 8 ||
        !Number.isSafeInteger(rotation) || rotation < 0)
      throw new Error('Invalid MoySklad archive scheduler window')
    const LIMIT = 16
    const beyond = after ? or(
      gt(moyskladReadConsents.workspaceId, after.workspaceId),
      and(eq(moyskladReadConsents.workspaceId, after.workspaceId),
        gt(moyskladReadConsents.connectionId, after.connectionId)),
    ) : undefined
    const consents = await this.db.select().from(moyskladReadConsents).where(and(
      eq(moyskladReadConsents.enabled, true),
      isNull(moyskladReadConsents.revokedAt),
      gt(moyskladReadConsents.expiresAt, at),
      beyond,
    )).orderBy(asc(moyskladReadConsents.workspaceId),
      asc(moyskladReadConsents.connectionId)).limit(LIMIT)
    const pages: Array<MoyskladReadIdentity & {
      collection: string; nextOffset: number; approvedAt: string
    }> = []
    // Preserve cross-tenant fairness while using the already-bounded four-page
    // worker budget for a single consent. Otherwise one tenant with hundreds of
    // document positions progresses at only one page every 30 seconds.
    const perGrant = consents.length === 1
      ? max : Math.max(1, Math.floor(max / Math.min(consents.length, max)))
    let processedGrants = 0
    for (const grant of consents) {
      processedGrants += 1
      let slots = Math.min(perGrant, max - pages.length)
      const progress = await this.db.select({
        collection: moyskladReadProgress.collection,
        nextOffset: moyskladReadProgress.nextOffset,
        state: moyskladReadProgress.state,
      }).from(moyskladReadProgress).where(and(
        eq(moyskladReadProgress.workspaceId, grant.workspaceId),
        eq(moyskladReadProgress.connectionId, grant.connectionId),
        inArray(moyskladReadProgress.collection, grant.collections),
      ))
      // Finish already discovered document line items BEFORE choosing another
      // primary collection. A denied/429/unsupported base resource must not
      // permanently block valid positions from a previously fetched document.
      // Nested keys are durably created with their parent page in commitPage;
      // they can be processed safely while unrelated collections remain partial.
      const documentTypes = grant.collections.filter((name) =>
        POSITION_DOCUMENT_COLLECTIONS.has(name))
      if (documentTypes.length && slots > 0) {
        // Filter by CURRENT consent before LIMIT so obsolete scopes cannot hide
        // authorized work. Names interpolated into LIKE are from a fixed allowlist.
        const nested = await this.db.select({
          collection: moyskladReadProgress.collection,
          nextOffset: moyskladReadProgress.nextOffset,
        }).from(moyskladReadProgress).where(and(
          eq(moyskladReadProgress.workspaceId, grant.workspaceId),
          eq(moyskladReadProgress.connectionId, grant.connectionId),
          or(...documentTypes.map((name) =>
            like(moyskladReadProgress.collection, `positions:${name}:%`))),
          inArray(moyskladReadProgress.state, ['not_started', 'partial']),
        )).orderBy(asc(moyskladReadProgress.collection)).limit(16)
        // Reserve one page for an unfinished primary collection so a backlog of
        // customer orders cannot indefinitely hide retail sales/returns or product
        // catalogue pages. Every nested cursor is distinct within this window.
        const nestedQuota = slots > 1 ? slots - 1 : slots
        const eligible = nested.filter((p) =>
          grant.collections.includes(moyskladArchiveConsentCollection(p.collection) ?? ''))
          .slice(0, nestedQuota)
        for (const item of eligible) {
          pages.push({
            workspaceId: grant.workspaceId, connectionId: grant.connectionId,
            collection: item.collection, nextOffset: item.nextOffset,
            approvedAt: new Date(grant.approvedAt).toISOString(),
          })
          slots -= 1
        }
      }
      if (slots > 0) {
        const byCollection = new Map(progress.map((p) => [p.collection, p]))
        const turn = rotation % grant.collections.length
        const ordered = grant.collections.slice(turn).concat(grant.collections.slice(0, turn))
        for (const collection of ordered) {
          if (!/^[a-z][a-z0-9]{1,39}$/.test(collection)) continue
          const checkpoint = byCollection.get(collection)
          if (checkpoint && checkpoint.state !== 'partial' &&
              checkpoint.state !== 'not_started') continue
          pages.push({
            workspaceId: grant.workspaceId, connectionId: grant.connectionId,
            collection, nextOffset: checkpoint?.nextOffset ?? 0,
            approvedAt: new Date(grant.approvedAt).toISOString(),
          })
          slots -= 1
          if (slots === 0) break
        }
      }
      if (pages.length === max) break
    }
    // A single grant may fill the entire page budget. Do not set a resume
    // cursor past that sole grant: it would waste every second scheduler tick.
    // For more grants, resume exactly after the last processed tenant.
    const windowComplete = processedGrants === consents.length && consents.length < LIMIT
    const last = consents[processedGrants - 1]
    return {
      pages,
      nextAfter: windowComplete || !last
        ? null
        : { workspaceId: last.workspaceId, connectionId: last.connectionId },
    }
  }

  /**
   * Starts the next full pass for collections whose last pass ended (or stopped because the
   * provider total moved) at least `minAgeMs` ago, for currently consented sources only.
   * This is how changes, deletions and a stuck unstable pass are picked up: MoySklad has no
   * change feed AERA can rely on, so the archive re-reads and compares.
   */
  async startRescans(at: string, minAgeMs: number, max = 16): Promise<number> {
    if (!Number.isFinite(Date.parse(at)) || !Number.isInteger(minAgeMs) || minAgeMs < 60_000 ||
        !Number.isInteger(max) || max < 1 || max > 64)
      throw new Error('Invalid MoySklad archive rescan query')
    const before = new Date(Date.parse(at) - minAgeMs).toISOString()
    const due = await this.db.select({
      workspaceId: moyskladReadProgress.workspaceId,
      connectionId: moyskladReadProgress.connectionId,
      collection: moyskladReadProgress.collection,
      pass: moyskladReadProgress.pass,
    }).from(moyskladReadProgress)
      .innerJoin(moyskladReadConsents, and(
        eq(moyskladReadConsents.workspaceId, moyskladReadProgress.workspaceId),
        eq(moyskladReadConsents.connectionId, moyskladReadProgress.connectionId),
      ))
      .where(and(
        eq(moyskladReadConsents.enabled, true),
        gt(moyskladReadConsents.expiresAt, at),
        inArray(moyskladReadProgress.state, ['page_exhausted_unverified', 'provider_total_changed']),
        lte(moyskladReadProgress.checkedAt, before),
      ))
      .orderBy(asc(moyskladReadProgress.checkedAt))
      .limit(max)
    let started = 0
    for (const row of due) {
      // Compare-and-set on the pass number: two workers cannot both start the next pass.
      const updated = await this.db.update(moyskladReadProgress).set({
        nextOffset: 0, fetchedCount: 0, reportedTotal: null, state: 'not_started',
        pass: row.pass + 1, passStable: true, checkedAt: at,
      }).where(and(
        eq(moyskladReadProgress.workspaceId, row.workspaceId),
        eq(moyskladReadProgress.connectionId, row.connectionId),
        eq(moyskladReadProgress.collection, row.collection),
        eq(moyskladReadProgress.pass, row.pass),
        inArray(moyskladReadProgress.state, ['page_exhausted_unverified', 'provider_total_changed']),
      )).returning({ collection: moyskladReadProgress.collection })
      started += updated.length
    }
    return started
  }

  /** Operational status always discloses missing 100%-coverage evidence. */
  async coverage(identity: MoyskladReadIdentity & { collection: string }) {
    const match = and(
      eq(moyskladReadProgress.workspaceId, identity.workspaceId),
      eq(moyskladReadProgress.connectionId, identity.connectionId),
      eq(moyskladReadProgress.collection, identity.collection),
    )
    const [p] = await this.db.select().from(moyskladReadProgress).where(match).limit(1)
    const rows = and(
      eq(moyskladReadObjects.workspaceId, identity.workspaceId),
      eq(moyskladReadObjects.connectionId, identity.connectionId),
      eq(moyskladReadObjects.collection, identity.collection),
    )
    const [stored] = await this.db.select({ value: count() }).from(moyskladReadObjects)
      .where(and(rows, isNull(moyskladReadObjects.deletedAt)))
    const [deleted] = await this.db.select({ value: count() }).from(moyskladReadObjects)
      .where(and(rows, isNotNull(moyskladReadObjects.deletedAt)))
    return {
      ...identity,
      state: p?.state ?? 'not_started',
      fetchedCount: p?.fetchedCount ?? 0,
      storedCount: stored?.value ?? 0,
      reportedTotal: p?.reportedTotal ?? null,
      nextOffset: p?.nextOffset ?? 0,
      /** Rows a stable full pass no longer saw; kept as tombstones, not counted as stored. */
      deletedCount: deleted?.value ?? 0,
      pass: p?.pass ?? 1,
      lastCompletedAt: p?.lastCompletedAt ?? null,
      lastCompletedCount: p?.lastCompletedCount ?? null,
      /** null when the last pass was unstable, so nothing was inferred as deleted. */
      lastTombstoned: p?.lastTombstoned ?? null,
      complete: false as const,
      coveragePercent: null,
    }
  }

  /** Revocation purges raw PII immediately; expiry also requires scheduled cleanup. */
  async revoke(identity: MoyskladReadIdentity & { at: string }): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.update(moyskladReadConsents).set({ enabled: false, revokedAt: identity.at })
        .where(and(
          eq(moyskladReadConsents.workspaceId, identity.workspaceId),
          eq(moyskladReadConsents.connectionId, identity.connectionId),
        ))
      await tx.delete(moyskladReadObjects).where(and(
        eq(moyskladReadObjects.workspaceId, identity.workspaceId),
        eq(moyskladReadObjects.connectionId, identity.connectionId),
      ))
      await tx.delete(moyskladReadProgress).where(and(
        eq(moyskladReadProgress.workspaceId, identity.workspaceId),
        eq(moyskladReadProgress.connectionId, identity.connectionId),
      ))
    })
  }

  /**
   * Revalidate expiry under row lock, not just in the initial scan. Consent can be
   * re-granted while a slow worker is iterating; the old scan MUST NOT revoke a
   * newer still-valid consent, even across different worker processes.
   */
  async purgeExpired(at: string): Promise<number> {
    if (!Number.isFinite(Date.parse(at))) throw new Error('Invalid retention sweep timestamp')
    const expired = await this.db.select({
      workspaceId: moyskladReadConsents.workspaceId,
      connectionId: moyskladReadConsents.connectionId,
    }).from(moyskladReadConsents).where(and(
      eq(moyskladReadConsents.enabled, true),
      lte(moyskladReadConsents.expiresAt, at),
    ))
    let purged = 0
    for (const item of expired) {
      const removed = await this.db.transaction(async (tx) => {
        const [consent] = await tx.select().from(moyskladReadConsents)
          .where(and(
            eq(moyskladReadConsents.workspaceId, item.workspaceId),
            eq(moyskladReadConsents.connectionId, item.connectionId),
          )).for('update').limit(1)
        if (!consent || !consent.enabled || consent.revokedAt !== null ||
            Date.parse(consent.expiresAt) > Date.parse(at))
          return false
        await tx.update(moyskladReadConsents)
          .set({ enabled: false, revokedAt: at })
          .where(and(
            eq(moyskladReadConsents.workspaceId, item.workspaceId),
            eq(moyskladReadConsents.connectionId, item.connectionId),
          ))
        await tx.delete(moyskladReadObjects).where(and(
          eq(moyskladReadObjects.workspaceId, item.workspaceId),
          eq(moyskladReadObjects.connectionId, item.connectionId),
        ))
        await tx.delete(moyskladReadProgress).where(and(
          eq(moyskladReadProgress.workspaceId, item.workspaceId),
          eq(moyskladReadProgress.connectionId, item.connectionId),
        ))
        return true
      })
      if (removed) purged += 1
    }
    return purged
  }
}
