import { createRestClient, parseRestConfig, REST_CONNECTOR_KEY,
  type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import { moyskladCollection, type MoySkladReadCollection } from '@aera/connector-presets'
import { isConnectorError } from '@aera/connector-sdk'
import type { DrizzleMoyskladReadStore, MoyskladReadIdentity, MoyskladReadPage } from '@aera/db'
import type { IntegrationRuntime } from '@aera/integration-runtime'

const BASE = 'https://api.moysklad.ru/api/remap/1.2'
const PAGE_LIMIT = 100
const MAX_ROW_BYTES = 256_000
const MAX_PAGE_BYTES = 2_000_000

type ArchiveStore = Pick<DrizzleMoyskladReadStore,
  'activeConsentsPage' | 'connectionProgress' | 'isAuthorized' | 'commitPage'>
type Scope = MoyskladReadIdentity & { collections: string[]; approvedAt: string }

export type ArchiveSweepResult = {
  attemptedPages: number
  committedPages: number
  deniedPages: number
  rateLimitedPages: number
}

/**
 * Opt-in, bounded, owner-consented historical backfill. Does not change canonical finance,
 * enable read permissions, execute CRM writes, or claim provider snapshot completeness.
 *
 * Uses keyset fairness across workspaces and rotates categories per connection. Each page
 * is read only after both current owner consent and active tenant/source checks; Postgres
 * checks the same consent under a row lock before persisting ciphertext and cursor.
 */
export class MoyskladArchiveAutoBackfill {
  private running = false
  private after: MoyskladReadIdentity | undefined
  private readonly nextCollection = new Map<string, number>()
  private readonly pauseUntil = new Map<string, number>()
  private readonly deniedUntil = new Map<string, number>()

  constructor(
    private readonly store: ArchiveStore,
    private readonly runtime: IntegrationRuntime,
    private readonly egress: EgressPolicy,
    private readonly options: {
      now?: () => Date
      maxPages?: number
      workspaceAllowed?: (workspaceId: string) => Promise<boolean>
      transport?: RestTransport
    } = {},
  ) {
    if (!Number.isInteger(options.maxPages ?? 4) ||
        (options.maxPages ?? 4) < 1 || (options.maxPages ?? 4) > 8)
      throw new Error('Archive sweep must process 1..8 pages')
  }

  async tick(): Promise<ArchiveSweepResult> {
    const outcome: ArchiveSweepResult = {
      attemptedPages: 0, committedPages: 0,
      deniedPages: 0, rateLimitedPages: 0,
    }
    if (this.running) return outcome
    this.running = true
    try {
      const now = (this.options.now ?? (() => new Date()))()
      const batch = await this.store.activeConsentsPage(
        now.toISOString(), this.after, this.options.maxPages ?? 4,
      )
      if (!batch.length) {
        // A completed keyset scan wraps to the first tenant without replaying earlier pages.
        this.after = undefined
        return outcome
      }
      for (const scope of batch) {
        this.after = { workspaceId: scope.workspaceId, connectionId: scope.connectionId }
        const key = scope.workspaceId + ':' + scope.connectionId
        if ((this.pauseUntil.get(key) ?? 0) > now.getTime()) continue
        if (this.options.workspaceAllowed && !(await this.options.workspaceAllowed(scope.workspaceId)))
          continue
        const result = await this.processOnePage(scope, now, key)
        outcome.attemptedPages += result.attempted
        outcome.committedPages += result.committed
        outcome.deniedPages += result.denied
        outcome.rateLimitedPages += result.limited
      }
      return outcome
    } catch {
      // Provider/DB messages may contain PII. Worker logs only this controlled sentinel.
      throw new Error('MOYSKLAD_ARCHIVE_SWEEP_FAILED')
    } finally {
      this.running = false
    }
  }

  private async processOnePage(scope: Scope, now: Date, key: string):
    Promise<{ attempted: number; committed: number; denied: number; limited: number }> {
    const empty = { attempted: 0, committed: 0, denied: 0, limited: 0 }
    const repo = await this.runtime.store.forWorkspace(scope.workspaceId)
    const connection = await repo.getConnection(scope.connectionId)
    if (!connection || connection.id !== scope.connectionId ||
        connection.workspaceId !== scope.workspaceId ||
        connection.providerKey !== REST_CONNECTOR_KEY ||
        connection.health.status === 'disconnected' ||
        connection.health.status === 'action_required')
      return empty
    // A paused integration must not keep copying sensitive provider data.
    const pauses = await repo.listConnectionPauses()
    if (pauses.some((pause) => pause.connectionId === scope.connectionId))
      return empty
    const configured = parseRestConfig(connection.config ?? {})
    if (!configured.ok || configured.value.template !== 'moysklad' ||
        configured.value.baseUrl !== BASE || configured.value.auth.kind !== 'bearer')
      return empty

    const progress = await this.store.connectionProgress(scope)
    const byCollection = new Map(progress.map((p) => [p.collection, p]))
    // Stock reports require a different row identity and must never be mis-stored as documents.
    const available = scope.collections.filter((c) => {
      const meta = moyskladCollection(c)
      if (!meta || meta.group === 'report') return false
      if ((this.deniedUntil.get(key + ':' + c) ?? 0) > now.getTime()) return false
      const state = byCollection.get(c)?.state
      return !state || state === 'partial' || state === 'not_started'
    }) as MoySkladReadCollection[]
    if (!available.length) return empty
    const n = this.nextCollection.get(key) ?? 0
    const selected = available[n % available.length]!
    this.nextCollection.set(key, n + 1)
    const collection = moyskladCollection(selected)!
    const identity = { workspaceId: scope.workspaceId,
      connectionId: scope.connectionId, collection: selected }
    const checkedAt = now.toISOString()
    if (!(await this.store.isAuthorized({ ...identity, at: checkedAt }))) return empty

    // No client-supplied method, host, path, pagination or credentials.
    const parsed = parseRestConfig({
      baseUrl: BASE, template: 'moysklad',
      auth: { kind: 'bearer' },
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      resources: [{
        key: 'archive_read', entityType: 'product_or_service',
        path: collection.path, query: { order: 'id,asc' },
        responseRoot: 'rows', idPath: 'id',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
        pageSize: PAGE_LIMIT, timeoutMs: 30_000,
      }],
    })
    if (!parsed.ok) throw new Error('MOYSKLAD_ARCHIVE_SAFE_CONFIG_FAILED')
    const offset = byCollection.get(selected)?.nextOffset ?? 0
    const credentials = await this.runtime.vault.get(repo, identity)
    const client = createRestClient({
      config: parsed.value, policy: this.egress,
      ...(this.options.transport ? { transport: this.options.transport } : {}),
    })
    let page
    try {
      page = await client.fetchPage(
        parsed.value.resources[0]!, credentials, { offset }, undefined, now,
      )
    } catch (error) {
      if (isConnectorError(error) && error.code === 'AUTH_SCOPE_MISSING') {
        // A missing provider permission is NOT a zero-row archive.
        this.deniedUntil.set(key + ':' + selected, now.getTime() + 60 * 60_000)
        return { attempted: 1, committed: 0, denied: 1, limited: 0 }
      }
      if (isConnectorError(error) && error.code === 'RATE_LIMITED') {
        this.pauseUntil.set(key, now.getTime() +
          (error.retryAfterSeconds ?? 60) * 1_000)
        return { attempted: 1, committed: 0, denied: 0, limited: 1 }
      }
      this.pauseUntil.set(key, now.getTime() + 5 * 60_000)
      // Never retry aggressively on schema/5xx/authorization errors.
      return { attempted: 1, committed: 0, denied: 1, limited: 0 }
    }

    const raw = page.response.body
    const meta = raw && typeof raw === 'object' && !Array.isArray(raw) &&
      'meta' in raw && raw.meta && typeof raw.meta === 'object'
        ? raw.meta as Record<string, unknown> : null
    const reportedTotal =
      typeof meta?.['size'] === 'number' && Number.isSafeInteger(meta['size']) &&
      meta['size'] >= 0 ? meta['size'] : null

    let bytes = 0
    const rows: MoyskladReadPage['rows'] = page.records.map((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('MOYSKLAD_ARCHIVE_PROVIDER_RECORD_SHAPE')
      const record = value as Record<string, unknown>
      const id = record['id']
      if (typeof id !== 'string' || id.length < 1 || id.length > 256)
        throw new Error('MOYSKLAD_ARCHIVE_PROVIDER_RECORD_ID')
      const serialized = JSON.stringify(record)
      bytes += Buffer.byteLength(serialized)
      if (bytes > MAX_PAGE_BYTES || Buffer.byteLength(serialized) > MAX_ROW_BYTES)
        throw new Error('MOYSKLAD_ARCHIVE_PAGE_LIMIT_EXCEEDED')
      return { id, value: record }
    })
    const committed = await this.store.commitPage({
      ...identity, expectedOffset: offset,
      nextOffset: typeof page.next?.offset === 'number' ? page.next.offset : null,
      reportedTotal, checkedAt,
      consentApprovedAt: scope.approvedAt,
      committedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      rows,
    })
    return { attempted: 1, committed: committed ? 1 : 0, denied: 0, limited: 0 }
  }
}
