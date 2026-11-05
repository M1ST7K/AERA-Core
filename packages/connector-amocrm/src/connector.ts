import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  presentFieldsOf,
  readNumber,
  readString,
  sha256,
  type ConnectorContext,
  type ConnectorDefinition,
  type NormalizedEnvelope,
  type OAuthClientConfig,
  type ProviderSchemaMetadata,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import { defineCapabilities, normalizePhone, type OutcomeState } from '@aera/domain'
import { AMOCRM_CONNECTOR_KEY, parseAmoConfig, type AmoConfig } from './config'
import { createAmoClient, fetchTransport, type AmoClient, type AmoTransport } from './transport'

export const AMOCRM_CONNECTOR_VERSION = '1.0.0'
/**
 * Bump when the minimized contact payload changes in a way that must re-normalize contacts whose
 * amoCRM `updated_at` did not move. The revision is part of providerVersion, so the next full
 * reconcile bypasses the old raw-envelope dedupe exactly once and backfills `phone_hash`.
 */
export const AMO_CONTACT_NORMALIZATION_REVISION = 'names-v1'
/** Bumped when deal payloads gain a field, so the next scan refreshes rows it already has. */
export const AMO_DEAL_NORMALIZATION_REVISION = 'names-v1'
/** Longest client or deal name kept; amoCRM allows 255, the cabinet shows far less. */
const NAME_LIMIT = 160

/** amoCRM API maximum page size. */
export const AMO_MAX_PAGE_SIZE = 250
/** Bounded work per sync call; the worker calls again while `hasMore` is true. */
export const MAX_PAGES_PER_BATCH = 20

/** System statuses present in every amoCRM pipeline. */
export const AMO_WON_STATUS_ID = 142
export const AMO_LOST_STATUS_ID = 143

/** Provider entity types as AERA stores them. amoCRM calls deals "leads". */
export const AMO_ENTITY = { user: 'user', contact: 'contact', deal: 'lead' } as const
type AmoResource = 'users' | 'contacts' | 'leads'

export const AMO_CAPABILITIES = defineCapabilities({
  customers: true,
  opportunities: true,
  outcomes: true,
  staff: true,
  expectedValue: true,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customStatuses: true,
})

type Watermark = { at: number; ids: string[] }
type ScanState = {
  v: 1
  mode: 'full' | 'incremental'
  /** Index into the scan's resources; resources.length means the scan is complete. */
  r: number
  page: number
  /** Committed per-resource high watermarks (unix seconds of updated_at). */
  hw: Partial<Record<AmoResource, Watermark>>
  /** Watermarks observed in the current scan, committed when the scan completes. */
  pending: Partial<Record<AmoResource, Watermark>>
}

const RESOURCES: Record<ScanState['mode'], AmoResource[]> = {
  // Users have no updated_at filter in amoCRM; they are refreshed on full scans and reconciliation.
  full: ['users', 'contacts', 'leads'],
  incremental: ['contacts', 'leads'],
}

function encode(state: ScanState): string {
  return JSON.stringify(state)
}

function decode(cursor: string | null, mode: ScanState['mode']): ScanState {
  if (!cursor) return { v: 1, mode: 'full', r: 0, page: 1, hw: {}, pending: {} }
  let state: ScanState
  try {
    state = JSON.parse(cursor) as ScanState
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Sync cursor could not be decoded')
  }
  if (state?.v !== 1 || typeof state.r !== 'number' || !state.hw || !state.pending)
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Sync cursor could not be decoded')
  // A completed scan starts the next one from its committed watermarks.
  if (state.r >= RESOURCES[state.mode].length)
    return { v: 1, mode, r: 0, page: 1, hw: state.hw, pending: {} }
  return state
}

const unix = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined
const isoOf = (seconds: number) => new Date(seconds * 1000).toISOString()
const idOf = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? String(value) : undefined

function listOf(body: unknown, key: AmoResource): Array<Record<string, unknown>> {
  const embedded = (body as { _embedded?: Record<string, unknown> } | null)?._embedded
  const list = embedded?.[key]
  return Array.isArray(list)
    ? list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    : []
}

const hasNextPage = (body: unknown) =>
  Boolean((body as { _links?: { next?: { href?: unknown } } } | null)?._links?.next?.href)

/** One-way contact key for call matching. Raw phone values never enter RawConnectorEvent. */
function phoneHashOf(record: Record<string, unknown>): string | undefined {
  const fields = record['custom_fields_values']
  if (!Array.isArray(fields)) return undefined
  for (const field of fields) {
    if (!field || typeof field !== 'object') continue
    const typed = field as { field_code?: unknown; values?: unknown }
    if (typed.field_code !== 'PHONE' || !Array.isArray(typed.values)) continue
    for (const item of typed.values) {
      const value = (item as { value?: unknown } | null)?.value
      const phone = normalizePhone(value)
      if (phone) return sha256(phone)
    }
  }
  return undefined
}

/** The name the owner typed in amoCRM, trimmed; empty names stay unknown and are never made up. */
function nameOf(record: Record<string, unknown>): string | undefined {
  const raw = record['name']
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, NAME_LIMIT)
  const parts = [record['first_name'], record['last_name']].filter(
    (part): part is string => typeof part === 'string' && part.trim() !== '',
  )
  return parts.length ? parts.join(' ').trim().slice(0, NAME_LIMIT) : undefined
}

/**
 * Payloads keep client and deal names (owner decision 2026-11-05, ADR-022) but still no phones,
 * e-mails, notes or custom field values: phones travel only as a hash for call matching.
 */
function toEvent(
  resource: AmoResource,
  record: Record<string, unknown>,
  ctx: ConnectorContext,
  currency: string,
): RawConnectorEvent | null {
  const id = idOf(record['id'])
  if (!id) return null
  if (resource === 'users') {
    // Employee names are needed to break signals down by manager; they never leave the server
    // unpseudonymised towards AI providers (see docs/connectors/amocrm.md).
    const label = typeof record['name'] === 'string' ? record['name'].slice(0, 120) : undefined
    return {
      providerEntityType: AMO_ENTITY.user,
      providerEntityId: id,
      eventType: 'updated',
      occurredAt: ctx.historyFrom,
      providerVersion: sha256(label ?? ''),
      payload: { id, ...(label ? { label } : {}) },
    }
  }
  const createdAt = unix(record['created_at'])
  const updatedAt = unix(record['updated_at']) ?? createdAt
  if (createdAt === undefined || updatedAt === undefined) return null
  const eventType = createdAt === updatedAt ? 'created' : 'updated'
  const responsible = idOf(record['responsible_user_id'])
  if (resource === 'contacts') {
    const phoneHash = phoneHashOf(record)
    const label = nameOf(record)
    return {
      providerEntityType: AMO_ENTITY.contact,
      providerEntityId: id,
      eventType,
      occurredAt: isoOf(createdAt),
      // The stable revision forces one full-reconcile backfill whenever the payload gains a field
      // (phone_hash, then names), then dedupes normally on later scans.
      providerVersion: `${AMO_CONTACT_NORMALIZATION_REVISION}:${updatedAt}:${phoneHash ?? '-'}:${sha256(label ?? '')}`,
      payload: {
        id,
        ...(label ? { label } : {}),
        created_at: createdAt,
        updated_at: updatedAt,
        ...(responsible ? { responsible_user_id: responsible } : {}),
        ...(phoneHash ? { phone_hash: phoneHash } : {}),
      },
    }
  }
  const pipeline = idOf(record['pipeline_id'])
  const status = idOf(record['status_id'])
  const contacts = (record['_embedded'] as { contacts?: unknown } | undefined)?.contacts
  const main = Array.isArray(contacts)
    ? ((contacts as Array<{ id?: unknown; is_main?: unknown }>).find((c) => c.is_main) ??
      contacts[0])
    : undefined
  const contactId = idOf((main as { id?: unknown } | undefined)?.id)
  const price = typeof record['price'] === 'number' ? record['price'] : undefined
  const closedAt = unix(record['closed_at'])
  const lossReason = idOf(record['loss_reason_id'])
  const dealName = nameOf(record)
  return {
    providerEntityType: AMO_ENTITY.deal,
    providerEntityId: id,
    eventType,
    occurredAt: isoOf(createdAt),
    providerVersion: `${AMO_DEAL_NORMALIZATION_REVISION}:${updatedAt}:${sha256(dealName ?? '')}`,
    payload: {
      id,
      ...(dealName ? { label: dealName } : {}),
      ...(pipeline && status ? { status: `${pipeline}:${status}` } : {}),
      ...(pipeline ? { pipeline_id: pipeline } : {}),
      ...(price !== undefined ? { price, currency } : {}),
      ...(responsible ? { responsible_user_id: responsible } : {}),
      ...(contactId ? { contact_id: contactId } : {}),
      created_at: createdAt,
      updated_at: updatedAt,
      ...(closedAt ? { closed_at: closedAt } : {}),
      ...(lossReason ? { loss_reason_id: lossReason } : {}),
    },
  }
}

async function scan(
  client: AmoClient,
  ctx: ConnectorContext,
  currency: string,
  cursor: string | null,
  mode: ScanState['mode'],
  pageSize: number,
): Promise<SyncBatch> {
  const state = decode(cursor, mode)
  const resources = RESOURCES[state.mode]
  const events: RawConnectorEvent[] = []
  for (let pages = 0; pages < MAX_PAGES_PER_BATCH && state.r < resources.length; pages += 1) {
    const resource = resources[state.r]!
    const watermark = state.mode === 'incremental' ? state.hw[resource] : undefined
    const query: Record<string, string> = { page: String(state.page), limit: String(pageSize) }
    if (resource !== 'users') query['order[updated_at]'] = 'asc'
    if (resource === 'leads') query['with'] = 'contacts'
    if (watermark) query['filter[updated_at][from]'] = String(watermark.at)
    const response = await client.get(resource === 'leads' ? 'leads' : resource, query)
    const records = response.status === 204 ? [] : listOf(response.body, resource)

    for (const record of records) {
      const updated = unix(record['updated_at'])
      const id = idOf(record['id'])
      if (watermark && updated !== undefined && id) {
        if (updated < watermark.at) continue
        if (updated === watermark.at && watermark.ids.includes(id)) continue
      }
      const event = toEvent(resource, record, ctx, currency)
      if (!event) continue
      events.push(event)
      if (resource !== 'users' && updated !== undefined) {
        const seen = state.pending[resource] ?? state.hw[resource]
        if (!seen || updated > seen.at) state.pending[resource] = { at: updated, ids: [id!] }
        else if (updated === seen.at)
          state.pending[resource] = { at: updated, ids: [...new Set([...seen.ids, id!])] }
      }
    }

    const done = response.status === 204 || records.length < pageSize || !hasNextPage(response.body)
    if (done) {
      state.r += 1
      state.page = 1
    } else state.page += 1
    if (events.length > 0 && state.r < resources.length)
      return { events, nextCursor: encode(state), hasMore: true }
  }
  if (state.r < resources.length) return { events, nextCursor: encode(state), hasMore: true }
  // Scan complete: commit watermarks so the next run is incremental.
  const committed: ScanState = {
    ...state,
    hw: { ...state.hw, ...state.pending },
    pending: {},
  }
  return { events, nextCursor: encode(committed), hasMore: false }
}

export type AmoPipeline = {
  id: string
  name: string
  statuses: Array<{ id: string; name: string; type: number }>
}

export async function fetchAmoAccount(client: AmoClient) {
  const response = await client.get('account')
  const body = (response.body ?? {}) as Record<string, unknown>
  const currency =
    typeof body['currency'] === 'string' && /^[A-Z]{3}$/.test(body['currency'])
      ? body['currency']
      : 'RUB'
  return {
    id: idOf(body['id']) ?? null,
    name: typeof body['name'] === 'string' ? body['name'].slice(0, 120) : null,
    currency,
  }
}

export async function fetchAmoPipelines(client: AmoClient): Promise<AmoPipeline[]> {
  const response = await client.get('leads/pipelines')
  const embedded = (response.body as { _embedded?: { pipelines?: unknown } } | null)?._embedded
  const raw = Array.isArray(embedded?.pipelines) ? embedded.pipelines : []
  return raw.flatMap((p: Record<string, unknown>) => {
    const id = idOf(p['id'])
    if (!id) return []
    const statuses = (p['_embedded'] as { statuses?: unknown } | undefined)?.statuses
    return [
      {
        id,
        name: typeof p['name'] === 'string' ? p['name'] : id,
        statuses: (Array.isArray(statuses) ? statuses : []).flatMap(
          (s: Record<string, unknown>) => {
            const sid = idOf(s['id'])
            return sid
              ? [
                  {
                    id: sid,
                    name: typeof s['name'] === 'string' ? s['name'] : sid,
                    type: typeof s['type'] === 'number' ? s['type'] : 0,
                  },
                ]
              : []
          },
        ),
      },
    ]
  })
}

/**
 * Starting mapping for a new connection: the two system statuses have fixed meaning, the
 * "unsorted" stage is a fresh request, and every other stage is a deal in progress. The user can
 * change any of it; the profile is versioned like every other mapping.
 */
export function defaultAmoStatusMap(pipelines: AmoPipeline[]): Record<string, OutcomeState> {
  const map: Record<string, OutcomeState> = {}
  for (const pipeline of pipelines)
    for (const status of pipeline.statuses) {
      const key = `${pipeline.id}:${status.id}`
      if (status.id === String(AMO_WON_STATUS_ID)) map[key] = 'completed'
      else if (status.id === String(AMO_LOST_STATUS_ID)) map[key] = 'lost'
      else map[key] = status.type === 1 ? 'created' : 'qualified'
    }
  return map
}

export type AmoConnectorOptions = {
  config: AmoConfig
  transport?: AmoTransport
  /** Tests use small pages to exercise pagination. */
  pageSize?: number
  /**
   * The AERA OAuth integration (server configuration). Needed to refresh connections made
   * through OAuth consent; long-lived-token connections ignore it.
   */
  oauth?: OAuthClientConfig | undefined
}

export function amoClientFor(
  ctx: Pick<ConnectorContext, 'credentials' | 'now'> &
    Partial<Pick<ConnectorContext, 'workspaceId' | 'connectionId' | 'credentialStore'>>,
  config: Pick<AmoConfig, 'subdomain' | 'zone'>,
  transport: AmoTransport = fetchTransport,
  oauth?: OAuthClientConfig,
): AmoClient {
  return createAmoClient({
    config,
    token: ctx.credentials['accessToken'],
    credentials: ctx.credentials,
    transport,
    now: ctx.now,
    ...(oauth
      ? {
          oauth: {
            client: oauth,
            key: `${ctx.workspaceId ?? ''}:${ctx.connectionId ?? `${config.subdomain}.${config.zone}`}`,
            store: ctx.credentialStore,
          },
        }
      : {}),
  })
}

export function createAmoConnector(options: AmoConnectorOptions): ConnectorDefinition {
  const transport = options.transport ?? fetchTransport
  const pageSize = Math.min(AMO_MAX_PAGE_SIZE, Math.max(1, options.pageSize ?? AMO_MAX_PAGE_SIZE))
  const { config } = options
  const client = (ctx: ConnectorContext) => amoClientFor(ctx, config, transport, options.oauth)

  return defineConnector({
    key: AMOCRM_CONNECTOR_KEY,
    displayName: 'amoCRM',
    version: AMOCRM_CONNECTOR_VERSION,
    categories: ['crm', 'sales'],
    emits: ['customer', 'opportunity', 'staff_member'],
    authStrategy: { kind: 'static_token', fields: ['accessToken'] },
    capabilities: AMO_CAPABILITIES,

    async testConnection(ctx) {
      try {
        await fetchAmoAccount(client(ctx))
        return {
          ok: true,
          accountDescriptor: `${config.subdomain}.${config.zone}`,
          capabilities: AMO_CAPABILITIES,
        }
      } catch (error) {
        if (error instanceof ConnectorError)
          return { ok: false, code: error.code, message: error.message }
        throw error
      }
    },

    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: RESOURCES.full }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(client(ctx), ctx, config.currency, cursor, 'incremental', pageSize)
    },

    /** A full re-read that catches changes and users the incremental filter cannot see. */
    reconcile(ctx, cursor) {
      const state = cursor ?? encode({ v: 1, mode: 'full', r: 0, page: 1, hw: {}, pending: {} })
      return scan(client(ctx), ctx, config.currency, state, 'full', pageSize)
    },

    async getSchemaMetadata(ctx): Promise<ProviderSchemaMetadata> {
      const pipelines = await fetchAmoPipelines(client(ctx))
      return {
        entities: [
          {
            providerEntityType: AMO_ENTITY.deal,
            fields: [
              { name: 'label', type: 'string' },
              { name: 'status', type: 'string' },
              { name: 'price', type: 'number' },
              { name: 'responsible_user_id', type: 'string' },
              { name: 'contact_id', type: 'string' },
            ],
            statuses: pipelines.flatMap((p) => p.statuses.map((s) => `${p.id}:${s.id}`)),
          },
          {
            providerEntityType: AMO_ENTITY.contact,
            fields: [
              { name: 'label', type: 'string' },
              { name: 'phone_hash', type: 'string' },
            ],
          },
          { providerEntityType: AMO_ENTITY.user, fields: [{ name: 'label', type: 'string' }] },
        ],
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      const ref = (type: string, key: string) => {
        const value = readString(payload, key)
        return value ? { providerEntityType: type, providerEntityId: value } : undefined
      }
      switch (envelope.providerEntityType) {
        case AMO_ENTITY.user:
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: {
                displayLabel: readString(payload, 'label') ?? `amoCRM ${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        case AMO_ENTITY.contact: {
          const staff = ref(AMO_ENTITY.user, 'responsible_user_id')
          const phoneHash = readString(payload, 'phone_hash')
          const contactName = readString(payload, 'label')
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              // No name in amoCRM leaves the bare number, which the cabinet shows as a number, not a name.
              attributes: { displayLabel: contactName ?? envelope.providerEntityId },
              relations: staff ? { staff } : {},
              crossReferences: phoneHash ? [{ field: 'phone_hash', value: phoneHash }] : [],
              presentFields,
            }),
          ]
        }
        case AMO_ENTITY.deal: {
          const price = readNumber(payload, 'price')
          const currency = readString(payload, 'currency')
          const customer = ref(AMO_ENTITY.contact, 'contact_id')
          const staff = ref(AMO_ENTITY.user, 'responsible_user_id')
          const dealName = readString(payload, 'label')
          return [
            buildEnvelope(envelope, {
              canonicalType: 'opportunity',
              nativeStatus: readString(payload, 'status') ?? '',
              attributes: {
                ...(dealName ? { displayLabel: dealName } : {}),
                ...(price !== undefined && currency
                  ? { expectedValue: { amountMinor: Math.round(price * 100), currency } }
                  : {}),
              },
              relations: { ...(customer ? { customer } : {}), ...(staff ? { staff } : {}) },
              presentFields,
            }),
          ]
        }
        default:
          return []
      }
    },
  })
}

/** Registry entry point: rebuilds the connector from a stored connection configuration. */
export function createAmoConnectorFromConfig(
  stored: Readonly<Record<string, unknown>>,
  transport?: AmoTransport,
  oauth?: OAuthClientConfig,
): ConnectorDefinition {
  const parsed = parseAmoConfig(stored)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored amoCRM configuration is invalid')
  return createAmoConnector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(oauth ? { oauth } : {}),
  })
}
