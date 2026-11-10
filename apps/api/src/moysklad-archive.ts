import {
  moyskladArchivePositionsKey,
  type DrizzleMoyskladReadStore,
  type DrizzleAskMoyskladNativeStore,
} from '@aera/db'
import {
  createRestClient,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  type EgressPolicy,
  type RestTransport,
} from '@aera/connector-rest'
import { isConnectorError } from '@aera/connector-sdk'
import type { WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import {
  moyskladCollection,
  moyskladPositionsPath,
  normalizeMoyskladArchiveRow,
} from './moysklad-read'
import { RateLimiter } from './rate-limit'
import { registerAskMoyskladNativeRoutes } from './ask-aera-moysklad-native-routes'

export type MoyskladArchiveRouteDeps = {
  store: DrizzleMoyskladReadStore
  askNativeStore?: DrizzleAskMoyskladNativeStore
  runtime: IntegrationRuntime
  restEgress: EgressPolicy
  now: () => Date
  access: (
    c: Context<Env>,
    permission?: WorkspacePermission,
  ) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
  /** Synthetic test seam, never supplied by production. */
  restTransport?: RestTransport
}

const BASE_URL = 'https://api.moysklad.ru/api/remap/1.2'
const MAX_RETENTION_DAYS = 30
const PAGE_SIZE = 100
const DAY = 24 * 60 * 60_000
const consentPhrase = 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE'

/**
 * Explicit, owner-initiated read-only archive. No implicit import after connecting a token.
 * A single POST step fetches at most 100 records, persists encrypted payloads and atomically
 * advances the per-resource cursor; it cannot prove 100% source coverage.
 *
 * This module is feature-gated OFF by default at production bootstrap.
 */
export function registerMoyskladArchiveRoutes(app: Hono<Env>, deps: MoyskladArchiveRouteDeps) {
  const limiter = new RateLimiter(deps.now, 20, 60_000)
  const path = '/workspaces/:workspaceId/connections/:connectionId/moysklad/archive'

  const owner = async (c: Context<Env>) => {
    const { repo, role } = await deps.access(c, 'integrations.manage')
    if (role !== 'owner') throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const connection = await repo.getConnection(c.req.param('connectionId') ?? '')
    if (
      !connection ||
      connection.providerKey !== REST_CONNECTOR_KEY ||
      connection.health.status === 'disconnected'
    )
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const parsed = parseRestConfig(connection.config ?? {})
    if (
      !parsed.ok ||
      parsed.value.template !== 'moysklad' ||
      parsed.value.baseUrl !== BASE_URL ||
      (parsed.value.auth.kind !== 'bearer' && parsed.value.auth.kind !== 'basic')
    )
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    return { repo, connection, config: parsed.value }
  }

  const collection = (c: Context<Env>) => {
    const key = c.req.param('collection') ?? ''
    const item = moyskladCollection(key)
    if (!item) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return item
  }

  app.post(path + '/consent', async (c) => {
    const { repo, connection } = await owner(c)
    const body = await jsonObject(c)
    const provided = body['collections']
    const days = body['retentionDays']
    if (
      body['confirmation'] !== consentPhrase ||
      !Array.isArray(provided) ||
      provided.length === 0 ||
      provided.length > 60 ||
      provided.some((key) => typeof key !== 'string' || !moyskladCollection(key)) ||
      new Set(provided).size !== provided.length ||
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > MAX_RETENTION_DAYS
    )
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    const approvedAt = deps.now().toISOString()
    const expiresAt = new Date(deps.now().getTime() + days * DAY).toISOString()
    await deps.store.grant({
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      approvedBy: c.get('userId'),
      approvedAt,
      expiresAt,
      collections: provided as string[],
    })
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      state: 'consented',
      connectionId: connection.id,
      collections: provided,
      expiresAt,
      // Consent resets the old archive, never changes canonical paid revenue.
      importedIntoCanonicalAnalytics: false,
    })
  })

  app.delete(path + '/consent', async (c) => {
    const { repo, connection } = await owner(c)
    await deps.store.revoke({
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      at: deps.now().toISOString(),
    })
    c.header('Cache-Control', 'no-store, private')
    return c.json({ state: 'revoked', recordsPurged: true })
  })

  app.get(path + '/coverage/:collection', async (c) => {
    const { repo, connection } = await owner(c)
    const item = collection(c)
    const id = { workspaceId: repo.workspaceId, connectionId: connection.id, collection: item.key }
    const authorized = await deps.store.isAuthorized({ ...id, at: deps.now().toISOString() })
    const coverage = await deps.store.coverage(id)
    c.header('Cache-Control', 'no-store, private')
    return c.json({ ...coverage, authorized, importedIntoCanonicalAnalytics: false })
  })

  /**
   * Independent live source-vs-encrypted-store count check. The number can
   * change mid-scan, so even equal totals NEVER imply a verified snapshot.
   * No source row payload is returned or stored by this endpoint.
   */
  app.get(path + '/reconcile/:collection', async (c) => {
    const { repo, connection, config } = await owner(c)
    const item = collection(c)
    const identity = {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      collection: item.key,
    }
    if (!(await deps.store.isAuthorized({ ...identity, at: deps.now().toISOString() })))
      throw new HttpError(403, 'READ_ARCHIVE_CONSENT_REQUIRED', 'errors.forbidden')
    const current = await deps.store.coverage(identity)
    const parsed = parseRestConfig({
      baseUrl: config.baseUrl,
      auth: config.auth,
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      resources: [
        {
          key: 'moysklad_count_probe',
          entityType: 'product_or_service',
          path: item.path,
          responseRoot: 'rows',
          idPath: 'id',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 1,
          timeoutMs: 30_000,
        },
      ],
    })
    if (!parsed.ok) throw new HttpError(500, 'VALIDATION_FAILED', 'errors.validation')
    const credentials = await deps.runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const client = createRestClient({
      config: parsed.value,
      policy: deps.restEgress,
      ...(deps.restTransport ? { transport: deps.restTransport } : {}),
    })
    try {
      const page = await client.fetchPage(
        parsed.value.resources[0]!,
        credentials,
        { offset: 0 },
        undefined,
        deps.now(),
      )
      const raw = page.response.body
      const meta =
        raw &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        'meta' in raw &&
        raw.meta &&
        typeof raw.meta === 'object'
          ? (raw.meta as Record<string, unknown>)
          : null
      const rawSize = meta?.['size']
      const sourceTotal =
        typeof rawSize === 'number' && Number.isSafeInteger(rawSize) && rawSize >= 0
          ? rawSize
          : null
      const countDifference = sourceTotal === null ? null : sourceTotal - current.storedCount
      const candidate =
        current.state === 'page_exhausted_unverified' &&
        sourceTotal !== null &&
        current.storedCount === sourceTotal &&
        current.fetchedCount === sourceTotal &&
        current.reportedTotal === sourceTotal
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        collection: item.key,
        state: candidate
          ? 'count_match_unverified'
          : sourceTotal === null
            ? 'source_total_unknown'
            : current.state !== 'page_exhausted_unverified'
              ? 'archive_incomplete'
              : countDifference === 0
                ? 'source_total_changed'
                : 'count_mismatch',
        checkedAt: deps.now().toISOString(),
        sourceTotal,
        storedCount: current.storedCount,
        fetchedCount: current.fetchedCount,
        archivedReportedTotal: current.reportedTotal,
        countDifference,
        sourceSnapshotGuaranteed: false,
        complete: false,
        importedIntoCanonicalAnalytics: false,
      })
    } catch (error) {
      if (isConnectorError(error) && error.code === 'AUTH_SCOPE_MISSING') {
        c.header('Cache-Control', 'no-store, private')
        return c.json({
          collection: item.key,
          state: 'permission_denied',
          checkedAt: deps.now().toISOString(),
          sourceTotal: null,
          storedCount: current.storedCount,
          countDifference: null,
          sourceSnapshotGuaranteed: false,
          complete: false,
          importedIntoCanonicalAnalytics: false,
        })
      }
      if (isConnectorError(error) && error.code === 'RATE_LIMITED')
        throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
      throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
    }
  })

  const archiveStep = async (c: Context<Env>, positions = false) => {
    const { repo, connection, config } = await owner(c)
    const item = collection(c)
    const documentId = c.req.param('documentId') ?? ''
    const positionPath = positions ? moyskladPositionsPath(item.key, documentId) : null
    if (positions && !positionPath) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const storageCollection = positions
      ? moyskladArchivePositionsKey(item.key, documentId)
      : item.key
    if (!storageCollection) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const identity = {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      collection: storageCollection,
    }
    const at = deps.now().toISOString()
    // Crucial: refuse to even decrypt the user's provider token before explicit consent.
    if (!(await deps.store.isAuthorized({ ...identity, at })))
      throw new HttpError(403, 'READ_ARCHIVE_CONSENT_REQUIRED', 'errors.forbidden')
    const consentApprovedAt = await deps.store.consentVersion({ ...identity, at })
    if (!consentApprovedAt)
      throw new HttpError(403, 'READ_ARCHIVE_CONSENT_REQUIRED', 'errors.forbidden')
    const before = await deps.store.coverage(identity)
    if (before.state === 'page_exhausted_unverified' || before.state === 'provider_total_changed')
      throw new HttpError(409, 'READ_ARCHIVE_RECONCILIATION_REQUIRED', 'errors.validation')

    const parsed = parseRestConfig({
      baseUrl: config.baseUrl,
      auth: config.auth,
      staticHeaders: { Accept: 'application/json;charset=utf-8' },
      timezone: '+03:00',
      resources: [
        {
          key: 'moysklad_archive',
          entityType: 'product_or_service',
          path: positionPath ?? item.path,
          // UUID ordering is supported by this provider where order is available.
          ...(item.group === 'report' ? {} : { query: { order: 'id,asc' } }),
          responseRoot: 'rows',
          idPath: 'id',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: PAGE_SIZE,
          timeoutMs: 30_000,
        },
      ],
    })
    if (!parsed.ok) throw new HttpError(500, 'VALIDATION_FAILED', 'errors.validation')
    const credentials = await deps.runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const client = createRestClient({
      config: parsed.value,
      policy: deps.restEgress,
      ...(deps.restTransport ? { transport: deps.restTransport } : {}),
    })
    try {
      const page = await client.fetchPage(
        parsed.value.resources[0]!,
        credentials,
        { offset: before.nextOffset },
        undefined,
        deps.now(),
      )
      const raw = page.response.body
      const meta =
        raw &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        'meta' in raw &&
        raw.meta &&
        typeof raw.meta === 'object'
          ? (raw.meta as Record<string, unknown>)
          : null
      const reportedTotal =
        typeof meta?.['size'] === 'number' && Number.isInteger(meta['size']) && meta['size'] >= 0
          ? meta['size']
          : null
      const rows = page.records.map((value) => {
        const row = normalizeMoyskladArchiveRow(positions ? storageCollection : item.key, value)
        if (!row) throw new HttpError(502, 'PROVIDER_SCHEMA_CHANGED', 'errors.providerUnavailable')
        return row
      })
      const committed = await deps.store.commitPage({
        ...identity,
        expectedOffset: before.nextOffset,
        nextOffset: typeof page.next?.offset === 'number' ? page.next.offset : null,
        reportedTotal,
        checkedAt: at,
        committedAt: deps.now().toISOString(),
        consentApprovedAt,
        rows,
      })
      if (!committed) throw new HttpError(409, 'READ_ARCHIVE_CURSOR_CHANGED', 'errors.validation')
      const coverage = await deps.store.coverage(identity)
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        collection: item.key,
        ...(positions ? { documentId, resourceKind: 'positions' } : { resourceKind: 'collection' }),
        state: coverage.state,
        fetchedInStep: rows.length,
        nextOffset: coverage.nextOffset,
        reportedTotal: coverage.reportedTotal,
        storedCount: coverage.storedCount,
        complete: false,
        importedIntoCanonicalAnalytics: false,
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (isConnectorError(error)) {
        if (error.code === 'AUTH_SCOPE_MISSING')
          throw new HttpError(403, 'SOURCE_AUTH_SCOPE_MISSING', 'errors.forbidden')
        if (error.code === 'RATE_LIMITED')
          throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
      }
      // No raw provider payload, token or exception string in the response.
      throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'errors.providerUnavailable')
    }
  }

  // Position pages require the exact parent document's consent and a validated UUID.
  app.post(path + '/step/:collection/:documentId/positions', (c) => archiveStep(c, true))
  app.post(path + '/step/:collection', (c) => archiveStep(c, false))
  if (deps.askNativeStore)
    registerAskMoyskladNativeRoutes(app, {
      store: deps.askNativeStore,
      now: deps.now,
      owner,
      reauthorize: (c) => deps.access(c, 'integrations.manage'),
    })
}
