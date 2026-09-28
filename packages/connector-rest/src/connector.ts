import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  sha256,
  stableStringify,
  type ConnectorContext,
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import {
  CAPABILITY_FOR_TYPE,
  defineCapabilities,
  isOutcomeBearing,
  type CanonicalType,
  type ConnectorCapabilities,
  type EntityFieldMap,
  type ErrorCode,
} from '@aera/domain'
import {
  authHeaders,
  REST_CONNECTOR_KEY,
  resourceUrl,
  type RestConfig,
  type RestEntityType,
  type RestResource,
} from './config'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { extractRecord, fieldMapFor } from './extract'
import { RestHttpError, safeGetJson, type JsonResponse, type SafeRequest } from './http'
import { readPath, scalarString } from './paths'

export const REST_CONNECTOR_VERSION = '1.0.0'

/** Bounded work per batch and per scan, so no configuration can request "all history forever". */
export const MAX_PAGES_PER_BATCH = 20
export const MAX_RECORDS_PER_RESOURCE_SCAN = 10_000
const MAX_WATERMARK_IDS = 200

type Watermark = { at: string; ids: string[] }
type PageState = { page?: number; offset?: number; cursor?: string }

type ScanState = {
  v: 1
  /** Index of the resource being scanned; resources.length means the scan is complete. */
  r: number
  page: PageState | null
  seen: number
  /** Committed high-watermarks per resource (last complete scan). */
  hw: Record<string, Watermark>
  /** Watermarks observed during the current scan, committed when the resource completes. */
  pending: Record<string, Watermark>
}

const fresh = (hw: Record<string, Watermark> = {}): ScanState => ({
  v: 1,
  r: 0,
  page: null,
  seen: 0,
  hw,
  pending: {},
})

function decodeCursor(cursor: string | null): ScanState {
  if (!cursor) return fresh()
  try {
    const state = JSON.parse(cursor) as ScanState
    if (state.v === 1 && typeof state.r === 'number' && state.hw && state.pending) return state
  } catch {
    // fall through
  }
  throw new ConnectorError('SYNC_CURSOR_INVALID', 'Sync cursor could not be decoded')
}

/** Capabilities follow from the configured resources and what the mapping can deliver. */
export function restCapabilities(
  config: Pick<RestConfig, 'resources'>,
  fieldMaps: Record<string, EntityFieldMap> = {},
): ConnectorCapabilities {
  const flags: Partial<Record<string, boolean>> = {}
  let expectedValue = false
  let verifiedRevenue = false
  let customStatuses = false
  for (const resource of config.resources) {
    flags[CAPABILITY_FOR_TYPE[resource.entityType]] = true
    const map = fieldMaps[resource.key] ?? {}
    if (map.status) customStatuses = true
    if (isOutcomeBearing(resource.entityType) && map.amount && map.currency) expectedValue = true
    if (resource.entityType === 'payment' && map.amount && map.currency && map.confirmed)
      verifiedRevenue = true
  }
  return defineCapabilities({
    ...flags,
    outcomes: config.resources.some((r) => isOutcomeBearing(r.entityType)),
    expectedValue,
    verifiedRevenue,
    polling: true,
    historicalSync: true,
    incrementalSync: true,
    customStatuses,
  })
}

export function httpStatusError(response: JsonResponse): ConnectorError {
  const status = response.status
  if (status === 401 || status === 403) {
    const challenge = String(response.headers['www-authenticate'] ?? '').toLowerCase()
    const code: ErrorCode =
      status === 403
        ? 'AUTH_SCOPE_MISSING'
        : challenge.includes('expired')
          ? 'AUTH_EXPIRED'
          : challenge.includes('revoked')
            ? 'AUTH_REVOKED'
            : 'AUTH_INVALID'
    return new ConnectorError(code, `Provider rejected the credentials (HTTP ${status})`)
  }
  if (status === 429) {
    const header = String(response.headers['retry-after'] ?? '')
    const seconds = /^\d+$/.test(header)
      ? Number(header)
      : Number.isNaN(Date.parse(header))
        ? 60
        : Math.ceil((Date.parse(header) - Date.now()) / 1000)
    return new ConnectorError('RATE_LIMITED', 'Provider rate limit reached', {
      retryAfterSeconds: Math.min(3_600, Math.max(1, seconds)),
    })
  }
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', `Provider HTTP ${status}`)
  return new ConnectorError('VALIDATION_FAILED', `Provider HTTP ${status} for the resource path`)
}

export function connectorErrorFromHttp(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error
  if (error instanceof RestHttpError) {
    if (error.failure === 'TIMEOUT' || error.failure === 'NETWORK')
      return new ConnectorError('PROVIDER_UNAVAILABLE', error.message)
    if (error.failure === 'INVALID_JSON')
      return new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Response is not JSON')
    return new ConnectorError('VALIDATION_FAILED', error.message)
  }
  return new ConnectorError('PROVIDER_UNAVAILABLE', 'Unexpected transport failure')
}

export type RestConnectorOptions = {
  config: RestConfig
  /** Persisted on the connection; derived with `restCapabilities` when the mapping is saved. */
  capabilities?: ConnectorCapabilities
  policy?: EgressPolicy
  /** Test seam for DNS resolution. */
  resolve?: SafeRequest['resolve']
}

export type PageResult = { records: unknown[]; response: JsonResponse; next: PageState | null }

export function createRestClient(options: RestConnectorOptions) {
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const headersFor = (credentials: Readonly<Record<string, string>>) => ({
    accept: 'application/json',
    'user-agent': `AERA-REST-Connector/${REST_CONNECTOR_VERSION}`,
    ...options.config.staticHeaders,
    ...authHeaders(options.config.auth, credentials),
  })

  async function request(
    resource: RestResource,
    credentials: Readonly<Record<string, string>>,
    page: PageState | null,
    since?: string,
  ): Promise<JsonResponse> {
    const url = resourceUrl(options.config, resource)
    const p = resource.pagination
    const size = String(resource.pageSize)
    if (p.kind === 'page') {
      url.searchParams.set(p.pageParam, String(page?.page ?? p.firstPage))
      if (p.sizeParam) url.searchParams.set(p.sizeParam, size)
    } else if (p.kind === 'offset') {
      url.searchParams.set(p.offsetParam, String(page?.offset ?? 0))
      url.searchParams.set(p.limitParam, size)
    } else if (p.kind === 'cursor') {
      if (page?.cursor) url.searchParams.set(p.cursorParam, page.cursor)
      if (p.sizeParam) url.searchParams.set(p.sizeParam, size)
    }
    if (since && resource.updatedSinceParam) url.searchParams.set(resource.updatedSinceParam, since)
    let response: JsonResponse
    try {
      response = await safeGetJson({
        url,
        headers: headersFor(credentials),
        policy,
        timeoutMs: resource.timeoutMs,
        ...(options.resolve ? { resolve: options.resolve } : {}),
      })
    } catch (error) {
      throw connectorErrorFromHttp(error)
    }
    if (response.status < 200 || response.status >= 300) throw httpStatusError(response)
    return response
  }

  function pageFrom(
    resource: RestResource,
    response: JsonResponse,
    page: PageState | null,
  ): PageResult {
    const root = readPath(response.body, resource.responseRoot)
    if (!Array.isArray(root))
      throw new ConnectorError(
        'PROVIDER_SCHEMA_CHANGED',
        `No record array at "${resource.responseRoot || '(body)'}"`,
      )
    const p = resource.pagination
    const records = root.slice(0, resource.pageSize * 2)
    let next: PageState | null = null
    if (p.kind === 'page' && records.length >= resource.pageSize)
      next = { page: (page?.page ?? p.firstPage) + 1 }
    else if (p.kind === 'offset' && records.length >= resource.pageSize)
      next = { offset: (page?.offset ?? 0) + records.length }
    else if (p.kind === 'cursor') {
      const cursor = scalarString(readPath(response.body, p.nextCursorPath))
      if (cursor && cursor !== page?.cursor && records.length > 0) next = { cursor }
    }
    return { records, response, next }
  }

  async function fetchPage(
    resource: RestResource,
    credentials: Readonly<Record<string, string>>,
    page: PageState | null,
    since?: string,
  ): Promise<PageResult> {
    return pageFrom(resource, await request(resource, credentials, page, since), page)
  }

  return { request, pageFrom, fetchPage, headersFor }
}

/**
 * Universal REST connector: a user-described JSON API (GET only) mapped onto canonical
 * entities by the versioned mapping profile. No provider names, no code execution.
 */
export function createRestConnector(options: RestConnectorOptions): ConnectorDefinition {
  const { config } = options
  const capabilities = options.capabilities ?? restCapabilities(config)
  const byKey = new Map(config.resources.map((r) => [r.key, r]))
  const client = createRestClient(options)

  async function scan(
    ctx: ConnectorContext,
    cursor: string | null,
    useWatermarks: boolean,
  ): Promise<SyncBatch> {
    const state = decodeCursor(cursor)
    const events: RawConnectorEvent[] = []
    const warnings = new Set<string>()
    const mappingVersion = ctx.mapping?.version ?? 0
    for (let pages = 0; pages < MAX_PAGES_PER_BATCH; pages += 1) {
      const resource = config.resources[state.r]
      if (!resource) {
        return {
          events,
          nextCursor: JSON.stringify(fresh(state.hw)),
          hasMore: false,
          warnings: [...warnings],
        }
      }
      const watermark = useWatermarks ? state.hw[resource.key] : undefined
      const since = watermark?.at ?? ctx.historyFrom
      const { records, next } = await client.fetchPage(resource, ctx.credentials, state.page, since)
      const fieldMap = fieldMapFor(ctx.mapping, resource.key)
      const pending = state.pending[resource.key] ?? { at: '', ids: [] }
      for (const record of records) {
        const item = extractRecord(record, resource, fieldMap)
        if (!item.id) {
          warnings.add('RECORD_WITHOUT_EXTERNAL_ID')
          continue
        }
        const businessTime = item.createdAt ?? item.updatedAt
        if (
          businessTime &&
          businessTime < ctx.historyFrom &&
          (!item.updatedAt || item.updatedAt < ctx.historyFrom)
        ) {
          continue
        }
        if (item.updatedAt) {
          if (item.updatedAt > pending.at) {
            pending.at = item.updatedAt
            pending.ids = [item.id]
          } else if (item.updatedAt === pending.at && pending.ids.length < MAX_WATERMARK_IDS)
            pending.ids.push(item.id)
          if (
            watermark &&
            (item.updatedAt < watermark.at ||
              (item.updatedAt === watermark.at && watermark.ids.includes(item.id)))
          )
            continue
        }
        events.push({
          providerEntityType: resource.key,
          providerEntityId: item.id,
          eventType: 'snapshot',
          occurredAt: item.createdAt ?? item.updatedAt ?? ctx.now().toISOString(),
          // The mapping version is part of the version, so a confirmed mapping change
          // re-normalizes history on the next full scan instead of being deduplicated away.
          providerVersion: `m${mappingVersion}:${sha256(stableStringify(item.payload)).slice(0, 32)}`,
          payload: item.payload,
        })
      }
      state.pending[resource.key] = pending
      state.seen += records.length
      const limitReached = state.seen >= MAX_RECORDS_PER_RESOURCE_SCAN
      if (limitReached) warnings.add('RECORD_LIMIT_REACHED')
      if (next && !limitReached) state.page = next
      else {
        if (pending.at) state.hw[resource.key] = pending
        delete state.pending[resource.key]
        state.r += 1
        state.page = null
        state.seen = 0
      }
      if (events.length > 0 && state.r < config.resources.length)
        return { events, nextCursor: JSON.stringify(state), hasMore: true, warnings: [...warnings] }
    }
    return {
      events,
      nextCursor: JSON.stringify(state),
      hasMore: state.r < config.resources.length,
      warnings: [...warnings],
    }
  }

  const ref = (type: unknown, id: unknown): EntityRef | undefined =>
    typeof type === 'string' && typeof id === 'string'
      ? { providerEntityType: type, providerEntityId: id }
      : undefined

  return defineConnector({
    key: REST_CONNECTOR_KEY,
    displayName: 'REST API',
    version: REST_CONNECTOR_VERSION,
    categories: ['custom_api'],
    emits: [...new Set(config.resources.map((r) => r.entityType))] as CanonicalType[],
    authStrategy:
      config.auth.kind === 'none'
        ? { kind: 'none' }
        : {
            kind: 'static_token',
            fields:
              config.auth.kind === 'bearer'
                ? ['token']
                : config.auth.kind === 'api_key_header'
                  ? ['apiKey']
                  : ['username', 'password'],
          },
    capabilities,

    async testConnection(ctx) {
      const resource = config.resources[0]!
      try {
        await client.fetchPage(resource, ctx.credentials, null, ctx.historyFrom)
        return { ok: true, accountDescriptor: new URL(config.baseUrl).host, capabilities }
      } catch (error) {
        const e = connectorErrorFromHttp(error)
        return { ok: false, code: e.code, message: e.message }
      }
    },

    async startInitialSync(ctx) {
      return {
        cursor: null,
        historyFrom: ctx.historyFrom,
        resources: config.resources.map((r) => r.key),
      }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor, true)
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor, false)
    },

    async getSchemaMetadata() {
      return {
        entities: config.resources.map((r) => ({
          providerEntityType: r.key,
          fields: [{ name: r.idPath, type: 'id' }],
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const resource = byKey.get(envelope.providerEntityType)
      if (!resource) return []
      const invalid = payload['invalid']
      if (Array.isArray(invalid) && invalid.length > 0)
        throw new ConnectorError(
          'MAPPING_INVALID',
          `Unparseable mapped fields: ${invalid.join(', ')}`,
        )
      const type: RestEntityType = resource.entityType
      const presentFields = Object.keys(payload).filter(
        (k) => payload[k] !== undefined && payload[k] !== null,
      )
      const amount =
        typeof payload['amount_minor'] === 'number' ? payload['amount_minor'] : undefined
      const currency = typeof payload['currency'] === 'string' ? payload['currency'] : undefined
      const money = amount !== undefined && currency ? { amountMinor: amount, currency } : undefined
      const status = typeof payload['status'] === 'string' ? payload['status'] : undefined
      const label = typeof payload['label'] === 'string' ? payload['label'] : undefined
      const customer = ref(payload['customer_type'], payload['customer_id'])
      const lead = ref(payload['lead_type'], payload['lead_id'])
      const outcome = ref(payload['outcome_type'], payload['outcome_id'])
      const crossReferences = Object.entries(payload)
        .filter(([k, v]) => k.startsWith('xref.') && typeof v === 'string')
        .map(([k, v]) => ({ field: k.slice(5), value: v as string }))

      switch (type) {
        case 'customer':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: { displayLabel: label ?? envelope.providerEntityId },
              presentFields,
            }),
          ]
        case 'lead':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'lead',
              attributes: {},
              nativeStatus: status ?? '',
              relations: customer ? { customer } : {},
              crossReferences,
              presentFields,
            }),
          ]
        case 'opportunity':
        case 'booking':
        case 'order':
          return [
            buildEnvelope(envelope, {
              canonicalType: type,
              attributes: money ? { expectedValue: money } : {},
              nativeStatus: status ?? '',
              relations: { ...(customer ? { customer } : {}), ...(lead ? { lead } : {}) },
              crossReferences,
              presentFields,
            }),
          ]
        case 'payment': {
          if (!money)
            throw new ConnectorError('MAPPING_INVALID', 'Payment record has no amount or currency')
          const refund = payload['direction'] === 'refund'
          return [
            buildEnvelope(envelope, {
              canonicalType: 'payment',
              attributes: {
                direction: refund ? 'refund' : 'incoming',
                amount: { amountMinor: Math.abs(money.amountMinor), currency: money.currency },
                confirmed: payload['confirmed'] === true,
              },
              operation:
                envelope.eventType === 'deleted'
                  ? 'deleted'
                  : refund
                    ? 'refunded'
                    : 'payment_recorded',
              relations: { ...(customer ? { customer } : {}), ...(outcome ? { outcome } : {}) },
              crossReferences,
              presentFields,
            }),
          ]
        }
        case 'operational_signal': {
          const kind = payload['kind']
          const signalKey = payload['signal_key']
          const unit = payload['unit']
          if (
            (kind !== 'metric' && kind !== 'deployment' && kind !== 'incident') ||
            typeof signalKey !== 'string' ||
            !signalKey ||
            (unit !== 'ratio' &&
              unit !== 'milliseconds' &&
              unit !== 'count' &&
              unit !== 'bytes' &&
              unit !== 'event')
          )
            throw new ConnectorError(
              'MAPPING_INVALID',
              'Operational signal requires a supported kind, signal key and unit',
            )
          const severity = payload['severity']
          if (
            severity !== undefined &&
            severity !== 'info' &&
            severity !== 'warning' &&
            severity !== 'critical'
          )
            throw new ConnectorError('MAPPING_INVALID', 'Operational signal severity is invalid')
          const number = (key: string) =>
            typeof payload[key] === 'number' ? (payload[key] as number) : undefined
          const text = (key: string) =>
            typeof payload[key] === 'string' ? (payload[key] as string) : undefined
          return [
            buildEnvelope(envelope, {
              canonicalType: 'operational_signal',
              attributes: {
                kind,
                signalKey,
                unit,
                ...(number('value') !== undefined ? { value: number('value')! } : {}),
                ...(number('baseline_value') !== undefined
                  ? { baselineValue: number('baseline_value')! }
                  : {}),
                ...(number('change_ratio') !== undefined
                  ? { changeRatio: number('change_ratio')! }
                  : {}),
                ...(text('service') ? { service: text('service')! } : {}),
                ...(text('environment') ? { environment: text('environment')! } : {}),
                ...(text('deployment_version')
                  ? { deploymentVersion: text('deployment_version')! }
                  : {}),
                ...(severity ? { severity } : {}),
                ...(text('ended_at') ? { endedAt: text('ended_at')! } : {}),
              },
              presentFields,
            }),
          ]
        }
        case 'product_or_service':
        case 'staff_member':
        case 'location':
          return [
            buildEnvelope(envelope, {
              canonicalType: type,
              attributes: { displayLabel: label ?? envelope.providerEntityId },
              presentFields,
            }),
          ]
      }
    },
  })
}
