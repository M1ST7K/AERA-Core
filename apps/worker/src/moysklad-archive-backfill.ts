import { and, eq, gt } from 'drizzle-orm'
import { moyskladCollection } from '@aera/connector-presets'
import {
  createRestClient, parseRestConfig, REST_CONNECTOR_KEY,
  type EgressPolicy, type RestTransport,
} from '@aera/connector-rest'
import { isConnectorError } from '@aera/connector-sdk'
import {
  moyskladReadConsents,
  type AeraDatabase,
  type DrizzleMoyskladReadStore,
} from '@aera/db'
import type { IntegrationRuntime } from '@aera/integration-runtime'

const API_BASE = 'https://api.moysklad.ru/api/remap/1.2'
const PAGE_SIZE = 100
const GRANTS_PER_TICK = 50

export type MoyskladBackfillDeps = {
  db: AeraDatabase
  archive: DrizzleMoyskladReadStore
  runtime: IntegrationRuntime
  egress: EgressPolicy
  allowed?: (workspaceId: string) => Promise<boolean>
  now?: () => Date
  /** Synthetic test transport only; omitted in production. */
  transport?: RestTransport
}

/** Harden untrusted provider records before they may enter encrypted storage. */
export function archiveBatch(raw: unknown, data: readonly unknown[]) {
  const meta = raw && typeof raw === 'object' && !Array.isArray(raw) &&
    'meta' in raw && raw.meta && typeof raw.meta === 'object'
      ? raw.meta as Record<string, unknown>
      : null
  const size = meta?.['size']
  const reportedTotal = typeof size === 'number' &&
    Number.isInteger(size) && size >= 0 ? size : null
  const rows = data.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('MOYSKLAD_ARCHIVE_SCHEMA_INVALID')
    const record = entry as Record<string, unknown>
    const id = record['id']
    if (typeof id !== 'string' || id.length < 1 || id.length > 256)
      throw new Error('MOYSKLAD_ARCHIVE_SCHEMA_INVALID')
    return { id, value: record }
  })
  if (new Set(rows.map((r) => r.id)).size !== rows.length)
    throw new Error('MOYSKLAD_ARCHIVE_SCHEMA_INVALID')
  return { reportedTotal, rows }
}

/**
 * Single-page, fair, user-consented raw read-backfill.
 * - OFF by default in production; requires explicit owner consent for every category.
 * - At most one GET page / tick; never alters canonical finance or invokes a write.
 * - All data stored encrypted, cursor atomically committed by the tenant DB store.
 * - Reports lacking id cannot be archived through this generic reader.
 * - Exhaustion is UNVERIFIED, not a successful reconciliation or full snapshot.
 * - No automatic retry of wrong credentials, unknown permissions or 429 within cooldown.
 */
export class MoyskladOwnerConsentedBackfill {
  private running = false
  private grantPage = 0
  private roundRobin = 0
  private readonly cooldowns = new Map<string, number>()
  private readonly now: () => Date

  constructor(private readonly deps: MoyskladBackfillDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  async tick(): Promise<number> {
    if (this.running) return 0
    this.running = true
    try {
      const at = this.now().toISOString()
      const grants = await this.deps.db.select({
        workspaceId: moyskladReadConsents.workspaceId,
        connectionId: moyskladReadConsents.connectionId,
        collections: moyskladReadConsents.collections,
      }).from(moyskladReadConsents).where(and(
        eq(moyskladReadConsents.enabled, true),
        gt(moyskladReadConsents.expiresAt, at),
      )).orderBy(
        moyskladReadConsents.workspaceId,
        moyskladReadConsents.connectionId,
      ).limit(GRANTS_PER_TICK).offset(this.grantPage * GRANTS_PER_TICK)
      this.grantPage = grants.length === GRANTS_PER_TICK ? this.grantPage + 1 : 0
      if (grants.length === 0) return 0

      const rotate = this.roundRobin++ % grants.length
      const ordered = grants.slice(rotate).concat(grants.slice(0, rotate))
      for (const grant of ordered) {
        if (this.deps.allowed && !(await this.deps.allowed(grant.workspaceId))) continue
        const selected = grant.collections
          .map((key) => moyskladCollection(key))
          // Not all report endpoints return id/rows; do not silently corrupt snapshots.
          .filter((item) => item !== null && item.group !== 'report')
        if (selected.length === 0) continue
        const start = this.roundRobin % selected.length
        const categories = selected.slice(start).concat(selected.slice(0, start))
        for (const category of categories) {
          const key = [grant.workspaceId, grant.connectionId, category.key].join('/')
          if ((this.cooldowns.get(key) ?? 0) > this.now().getTime()) continue
          const identity = {
            workspaceId: grant.workspaceId,
            connectionId: grant.connectionId,
            collection: category.key,
          }
          if (!(await this.deps.archive.isAuthorized({ ...identity, at: this.now().toISOString() })))
            continue
          const current = await this.deps.archive.coverage(identity)
          if (current.state !== 'not_started' && current.state !== 'partial') continue
          const repo = await this.deps.runtime.store.forWorkspace(grant.workspaceId)
          const connection = await repo.getConnection(grant.connectionId)
          if (!connection || connection.providerKey !== REST_CONNECTOR_KEY ||
              connection.health.status === 'disconnected') continue
          const config = parseRestConfig(connection.config ?? {})
          if (!config.ok || config.value.template !== 'moysklad' ||
              config.value.baseUrl !== API_BASE || config.value.auth.kind !== 'bearer')
            continue
          const read = parseRestConfig({
            baseUrl: API_BASE,
            auth: { kind: 'bearer' },
            staticHeaders: { Accept: 'application/json;charset=utf-8' },
            timezone: '+03:00',
            resources: [{
              key: 'moysklad_archive', entityType: 'product_or_service',
              path: category.path,
              query: { order: 'id,asc' }, responseRoot: 'rows', idPath: 'id',
              pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
              pageSize: PAGE_SIZE, timeoutMs: 30_000,
            }],
          })
          if (!read.ok) continue
          try {
            // GET token from vault only AFTER tenant, provider and consent checks.
            const credentials = await this.deps.runtime.vault.get(repo, identity)
            const client = createRestClient({
              config: read.value, policy: this.deps.egress,
              ...(this.deps.transport ? { transport: this.deps.transport } : {}),
            })
            const page = await client.fetchPage(
              read.value.resources[0]!, credentials, { offset: current.nextOffset },
              undefined, this.now(),
            )
            const batch = archiveBatch(page.response.body, page.records)
            // Another worker/revocation may win the DB CAS. That is not success.
            const written = await this.deps.archive.commitPage({
              ...identity, expectedOffset: current.nextOffset,
              nextOffset: typeof page.next?.offset === 'number' ? page.next.offset : null,
              reportedTotal: batch.reportedTotal,
              checkedAt: at, committedAt: this.now().toISOString(),
              rows: batch.rows,
            })
            if (written) return 1
          } catch (error) {
            if (!isConnectorError(error)) throw error
            // Permission denied does NOT mean empty. Minimize repeated provider traffic.
            if (error.code === 'RATE_LIMITED' || error.code === 'AUTH_SCOPE_MISSING' ||
                error.code === 'AUTH_EXPIRED' || error.code === 'AUTH_INVALID' ||
                error.code === 'AUTH_REVOKED') {
              const duration = error.code === 'RATE_LIMITED'
                ? (error.retryAfterSeconds ?? 60) * 1000
                : 30 * 60_000
              this.cooldowns.set(key, this.now().getTime() + duration)
              if (this.cooldowns.size > 500) this.cooldowns.clear()
              continue
            }
            throw error
          }
        }
      }
      return 0
    } finally {
      this.running = false
    }
  }
}
