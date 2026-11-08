import type { MoyskladReadIdentity, MoyskladReadPage } from '@aera/db'
import {
  createRestClient,
  parseRestConfig,
  type EgressPolicy,
  type RestTransport,
} from '@aera/connector-rest'
import {
  moyskladCollection,
  moyskladPositionsPath,
  normalizeMoyskladArchiveRow,
} from '@aera/connector-presets'
import { isConnectorError } from '@aera/connector-sdk'
import type { IntegrationRuntime } from '@aera/integration-runtime'

export type PendingArchivePage = {
  workspaceId: string
  connectionId: string
  collection: string
  nextOffset: number
  /** Current owner consent's immutable issuance instant. */
  approvedAt: string
}
export type ArchivePageAuthority = {
  pendingPageWindow(
    at: string,
    max: number,
    after?: MoyskladReadIdentity,
    rotation?: number,
  ): Promise<{ pages: PendingArchivePage[]; nextAfter: MoyskladReadIdentity | null }>
  isAuthorized(arg: PendingArchivePage & { at: string }): Promise<boolean>
  commitPage(page: MoyskladReadPage): Promise<boolean>
  /** Starts the next full pass of finished collections, so changes and deletions are seen. */
  startRescans?(at: string, minAgeMs: number, max?: number): Promise<number>
}

/** A finished collection is re-read once a day; MoySklad offers no change feed to rely on. */
export const MOYSKLAD_ARCHIVE_RESCAN_MS = 24 * 60 * 60_000
export type ReadArchivePage = (job: PendingArchivePage, at: Date) => Promise<MoyskladReadPage>

/** GET-only, strict origin and provider connection; no arbitrary paths or query expressions. */
export function providerArchivePage(
  runtime: IntegrationRuntime,
  policy: EgressPolicy,
  transport?: RestTransport,
): ReadArchivePage {
  return async (job, at) => {
    const nested = /^positions:([a-z][a-z0-9]{1,39}):([0-9a-f-]{36})$/i.exec(job.collection)
    const parent = nested ? nested[1]! : job.collection
    const resource = moyskladCollection(parent)
    const positionPath = nested ? moyskladPositionsPath(parent, nested[2]!) : null
    if (!resource || (nested && !positionPath))
      throw new Error('Unsupported auto-archive collection or document positions')
    const repo = await runtime.store.forWorkspace(job.workspaceId)
    const connection = await repo.getConnection(job.connectionId)
    if (
      !connection ||
      connection.providerKey !== 'rest-api' ||
      connection.health.status === 'disconnected'
    )
      throw new Error('MoySklad source unavailable')
    const paused = await repo.listConnectionPauses()
    if (paused.some((p) => p.connectionId === job.connectionId))
      throw new Error('MoySklad source paused')
    const stored = parseRestConfig(connection.config ?? {})
    if (
      !stored.ok ||
      stored.value.template !== 'moysklad' ||
      stored.value.baseUrl !== 'https://api.moysklad.ru/api/remap/1.2' ||
      (stored.value.auth.kind !== 'bearer' && stored.value.auth.kind !== 'basic')
    )
      throw new Error('MoySklad source mismatch')

    const parsed = parseRestConfig({
      baseUrl: stored.value.baseUrl,
      // Preserve only the already validated read-only source's authentication method.
      // MoySklad supports both API Bearer keys and a separately authenticated
      // username/password (Basic) login. Never translate one into the other.
      auth: stored.value.auth,
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      resources: [
        {
          key: 'archive',
          entityType: 'product_or_service',
          path: positionPath ?? resource.path,
          ...(resource.group === 'report' ? {} : { query: { order: 'id,asc' } }),
          responseRoot: 'rows',
          idPath: 'id',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 100,
          timeoutMs: 30_000,
        },
      ],
    })
    if (!parsed.ok) throw new Error('Invalid MoySklad archive read template')
    const secrets = await runtime.vault.get(repo, {
      workspaceId: job.workspaceId,
      connectionId: job.connectionId,
    })
    const reader = createRestClient({
      config: parsed.value,
      policy,
      ...(transport ? { transport } : {}),
    })
    const page = await reader.fetchPage(
      parsed.value.resources[0]!,
      secrets,
      { offset: job.nextOffset },
      undefined,
      at,
    )
    const raw = page.response.body
    const meta =
      raw && typeof raw === 'object' && !Array.isArray(raw) && 'meta' in raw ? raw.meta : null
    const size =
      meta && typeof meta === 'object' && !Array.isArray(meta) && 'size' in meta ? meta.size : null
    const reportedTotal =
      typeof size === 'number' && Number.isInteger(size) && size >= 0 ? size : null
    const records = page.records.map((entry) => {
      const row = normalizeMoyskladArchiveRow(job.collection, entry)
      if (!row) throw new Error('MoySklad archive page has an invalid record identity')
      return row
    })
    return {
      workspaceId: job.workspaceId,
      connectionId: job.connectionId,
      collection: job.collection,
      expectedOffset: job.nextOffset,
      nextOffset: typeof page.next?.offset === 'number' ? page.next.offset : null,
      reportedTotal,
      consentApprovedAt: job.approvedAt,
      checkedAt: at.toISOString(),
      committedAt: new Date().toISOString(),
      rows: records,
    }
  }
}

/**
 * Opt-in, bounded automatic archive import. Never accesses a token before specific owner
 * consent and workspace freeze check; DB CAS rejects stale concurrent workers/renewal.
 * A page exhaustion is still UNVERIFIED until independent full snapshot reconciliation.
 */
export class MoyskladArchiveAutoSync {
  private running = false
  private readonly retryAfter = new Map<string, number>()
  private after: MoyskladReadIdentity | undefined
  private rotation = 0

  constructor(
    private readonly store: ArchivePageAuthority,
    private readonly readPage: ReadArchivePage,
    private readonly isWorkspaceAllowed: (workspaceId: string) => Promise<boolean>,
    private readonly now: () => Date = () => new Date(),
    private readonly rescanMs: number = MOYSKLAD_ARCHIVE_RESCAN_MS,
  ) {}

  async tick(): Promise<{ committed: number; rejected: number; deferred: number }> {
    if (this.running) return { committed: 0, rejected: 0, deferred: 0 }
    this.running = true
    try {
      let committed = 0,
        rejected = 0,
        deferred = 0
      const current = this.now()
      if (this.store.startRescans)
        await this.store.startRescans(current.toISOString(), this.rescanMs)
      const selection = await this.store.pendingPageWindow(
        current.toISOString(),
        4,
        this.after,
        this.rotation++,
      )
      this.after = selection.nextAfter ?? undefined
      for (const job of selection.pages) {
        const source = job.workspaceId + ':' + job.connectionId
        const resource = source + ':' + job.collection
        if (
          this.now().getTime() < (this.retryAfter.get(source) ?? 0) ||
          this.now().getTime() < (this.retryAfter.get(resource) ?? 0)
        ) {
          deferred += 1
          continue
        }
        try {
          if (!(await this.isWorkspaceAllowed(job.workspaceId))) {
            deferred += 1
            continue
          }
          if (!(await this.store.isAuthorized({ ...job, at: this.now().toISOString() }))) {
            rejected += 1
            continue
          }
          const page = await this.readPage(job, this.now())
          // Must use actual post-GET wall-clock time, not the original scheduling instant.
          if (await this.store.commitPage({ ...page, committedAt: this.now().toISOString() }))
            committed += 1
          else rejected += 1
        } catch (err) {
          // Back off without logging PII/credentials. Do not retry bad scopes on each tick.
          const pause = isConnectorError(err)
            ? err.code === 'AUTH_SCOPE_MISSING'
              ? 60 * 60_000
              : err.code === 'RATE_LIMITED'
                ? Math.max(60_000, (err.retryAfterSeconds ?? 60) * 1_000)
                : 5 * 60_000
            : 30 * 60_000
          this.retryAfter.set(
            isConnectorError(err) && err.code === 'RATE_LIMITED' ? source : resource,
            this.now().getTime() + pause,
          )
          deferred += 1
        }
      }
      return { committed, rejected, deferred }
    } finally {
      this.running = false
    }
  }
}
