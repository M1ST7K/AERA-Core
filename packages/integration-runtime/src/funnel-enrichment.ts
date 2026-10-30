import { ConnectorError, type OAuthClients } from '@aera/connector-sdk'
import {
  createRestClient,
  DEFAULT_EGRESS_POLICY,
  parseTimestamp,
  readPath,
  scalarString,
  type EgressPolicy,
  type RestConfig,
  type RestOAuthContext,
  type RestResource,
  type RestTransport,
} from '@aera/connector-rest'
import type {
  CanonicalRecord,
  FunnelStageTransition,
  OutcomeState,
} from '@aera/domain'
import type { SuccessfulSyncHook } from './runtime'

export type CrmPipelineCatalog = Array<{
  id: string
  name: string
  order: number
  stages: Array<{ id: string; name: string; order: number; state?: OutcomeState }>
}>

type FetchOptions = {
  policy: EgressPolicy
  transport?: RestTransport
  oauthClients?: OAuthClients
  oauth?: RestOAuthContext
}

const MAX_CATEGORIES = 50
const MAX_STAGES_PER_PIPELINE = 200
const MAX_HISTORY_ROWS = 50_000
const HISTORY_PAGE_SIZE = 50
const MAX_STAGE_HISTORY = 100
/** Metadata is refreshed during ordinary incremental operation instead of becoming permanent cache. */
export const PIPELINE_CATALOG_REFRESH_MS = 24 * 60 * 60 * 1_000

const resource = (
  key: string,
  path: string,
  query: Record<string, string>,
  pagination: RestResource['pagination'] = { kind: 'none' },
): RestResource => ({
  key,
  entityType: 'opportunity',
  path,
  query,
  responseRoot: 'result',
  pagination,
  pageSize: HISTORY_PAGE_SIZE,
  timeoutMs: 15_000,
  idPath: 'ID',
})

function schema(message: string): never {
  throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', message)
}

function finiteOrder(value: unknown, fallback: number): number {
  const raw = scalarString(value)
  const parsed = raw === undefined ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

function stageState(row: unknown): OutcomeState | undefined {
  const full = scalarString(readPath(row, 'EXTRA.SEMANTICS'))?.toLowerCase()
  const compact = scalarString(readPath(row, 'SEMANTICS'))?.toUpperCase()
  if (full === 'success' || compact === 'S') return 'completed'
  if (full === 'failure' || full === 'apology' || compact === 'F') return 'lost'
  // P/process only means "not final"; it cannot distinguish a newly created deal from qualified.
  return undefined
}

function pipelineIdOf(value: unknown): string | null {
  const raw = scalarString(value)
  if (raw === undefined) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null
  return parsed === 0 ? 'default' : String(parsed)
}

function stageIdOf(value: unknown, pipelineId: string): string | null {
  const raw = scalarString(value)
  if (!raw) return null
  if (pipelineId === 'default') return raw
  const prefix = `C${pipelineId}:`
  return raw.startsWith(prefix) && raw.length > prefix.length ? raw.slice(prefix.length) : raw
}

function restClient(config: RestConfig, options: FetchOptions) {
  return createRestClient({
    config,
    policy: options.policy,
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
  })
}

async function request(
  client: ReturnType<typeof createRestClient>,
  resource: RestResource,
  credentials: Readonly<Record<string, string>>,
  page: { offset?: number } | null,
  options: FetchOptions,
) {
  return client.request(resource, credentials, page, undefined, undefined, options.oauth)
}

async function fetchCatalog(
  config: RestConfig,
  credentials: Readonly<Record<string, string>>,
  options: FetchOptions,
): Promise<CrmPipelineCatalog> {
  const client = restClient(config, options)
  const categoriesResponse = await request(
    client,
    resource('deal_categories', '/crm.category.list.json', { entityTypeId: '2' }),
    credentials,
    null,
    options,
  )
  const rawCategories = readPath(categoriesResponse.body, 'result.categories')
  if (!Array.isArray(rawCategories)) schema('Bitrix24 category response has no categories')
  if (rawCategories.length > MAX_CATEGORIES) schema('Bitrix24 returned too many deal categories')
  const categories = rawCategories
    .flatMap((row, index) => {
      const id = pipelineIdOf(readPath(row, 'id'))
      const name = scalarString(readPath(row, 'name'))
      return id && name
        ? [{ id, name: name.slice(0, 120), order: finiteOrder(readPath(row, 'sort'), index) }]
        : []
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  const result: CrmPipelineCatalog = []
  for (const category of categories) {
    const entityId = category.id === 'default' ? 'DEAL_STAGE' : `DEAL_STAGE_${category.id}`
    const response = await request(
      client,
      resource('deal_stages', '/crm.status.list.json', {
        'order[SORT]': 'ASC',
        'filter[ENTITY_ID]': entityId,
      }),
      credentials,
      null,
      options,
    )
    const rows = readPath(response.body, 'result')
    if (!Array.isArray(rows)) schema(`Bitrix24 status response has no result for ${entityId}`)
    if (rows.length > MAX_STAGES_PER_PIPELINE) schema(`Bitrix24 returned too many stages for ${entityId}`)
    const stages = rows
      .flatMap((row, index) => {
        const id = stageIdOf(readPath(row, 'STATUS_ID'), category.id)
        const name = scalarString(readPath(row, 'NAME'))
        if (!id || !name) return []
        const state = stageState(row)
        return [{
          id,
          name: name.slice(0, 120),
          order: finiteOrder(readPath(row, 'SORT'), index),
          ...(state ? { state } : {}),
        }]
      })
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    result.push({ ...category, stages })
  }
  return result
}

function catalogLookup(catalog: CrmPipelineCatalog) {
  const map = new Map<string, { pipelineName: string; stageName: string; order: number }>()
  for (const pipeline of catalog)
    for (const stage of pipeline.stages)
      map.set(`${pipeline.id}\u0000${stage.id}`, {
        pipelineName: pipeline.name,
        stageName: stage.name,
        order: stage.order,
      })
  return map
}

async function fetchHistory(
  config: RestConfig,
  credentials: Readonly<Record<string, string>>,
  catalog: CrmPipelineCatalog,
  options: FetchOptions,
): Promise<Map<string, FunnelStageTransition[]>> {
  const client = restClient(config, options)
  const historyResource = resource(
    'deal_stage_history',
    '/crm.stagehistory.list.json',
    {
      entityTypeId: '2',
      'order[ID]': 'ASC',
      'select[0]': 'ID',
      'select[1]': 'OWNER_ID',
      'select[2]': 'CATEGORY_ID',
      'select[3]': 'STAGE_ID',
      'select[4]': 'CREATED_TIME',
    },
    { kind: 'offset', offsetParam: 'start', firstOffset: 0 },
  )
  const lookup = catalogLookup(catalog)
  const grouped = new Map<string, FunnelStageTransition[]>()
  let offset = 0
  let seen = 0
  for (;;) {
    const response = await request(client, historyResource, credentials, { offset }, options)
    const totalRaw = scalarString(readPath(response.body, 'total'))
    const total = totalRaw === undefined ? Number.NaN : Number(totalRaw)
    if (Number.isFinite(total) && total > MAX_HISTORY_ROWS)
      schema('Bitrix24 stage history exceeds the safe import bound')
    const rows = readPath(response.body, 'result.items')
    if (!Array.isArray(rows)) schema('Bitrix24 stage history response has no items')
    seen += rows.length
    if (seen > MAX_HISTORY_ROWS) schema('Bitrix24 stage history exceeds the safe import bound')
    for (const row of rows) {
      const ownerId = scalarString(readPath(row, 'OWNER_ID'))
      const pipelineId = pipelineIdOf(readPath(row, 'CATEGORY_ID'))
      const stageId = pipelineId ? stageIdOf(readPath(row, 'STAGE_ID'), pipelineId) : null
      const observedAt = parseTimestamp(readPath(row, 'CREATED_TIME'))
      if (!ownerId || !pipelineId || !stageId || !observedAt) continue
      const meta = lookup.get(`${pipelineId}\u0000${stageId}`)
      const list = grouped.get(ownerId) ?? []
      list.push({
        pipelineId,
        stageId,
        observedAt,
        evidence: 'provider',
        ...(meta?.pipelineName ? { pipelineName: meta.pipelineName } : {}),
        ...(meta?.stageName ? { stageName: meta.stageName } : {}),
        ...(meta?.order !== undefined ? { order: meta.order } : {}),
      })
      grouped.set(ownerId, list)
    }
    if (rows.length < HISTORY_PAGE_SIZE) break
    offset += HISTORY_PAGE_SIZE
  }
  for (const [ownerId, rows] of grouped) {
    rows.sort((a, b) => a.observedAt.localeCompare(b.observedAt))
    const deduped: FunnelStageTransition[] = []
    for (const row of rows) {
      const last = deduped.at(-1)
      if (last?.pipelineId === row.pipelineId && last.stageId === row.stageId) continue
      deduped.push(row)
    }
    grouped.set(ownerId, deduped.slice(-MAX_STAGE_HISTORY))
  }
  return grouped
}

function sameStage(a: FunnelStageTransition, b: FunnelStageTransition) {
  return a.pipelineId === b.pipelineId && a.stageId === b.stageId
}

function mergeHistory(
  provider: readonly FunnelStageTransition[],
  observed: readonly FunnelStageTransition[],
): FunnelStageTransition[] {
  const ordered = [...provider, ...observed].sort(
    (a, b) => a.observedAt.localeCompare(b.observedAt) || (a.evidence === 'provider' ? -1 : 1),
  )
  const result: FunnelStageTransition[] = []
  for (const item of ordered) {
    const last = result.at(-1)
    if (last && sameStage(last, item)) continue
    result.push(item)
  }
  return result.slice(-MAX_STAGE_HISTORY)
}

function catalogMeta(catalog: CrmPipelineCatalog, pipelineId: string, stageId: string) {
  const pipeline = catalog.find((item) => item.id === pipelineId)
  const stage = pipeline?.stages.find((item) => item.id === stageId)
  return {
    ...(pipeline?.name ? { pipelineName: pipeline.name } : {}),
    ...(stage?.name ? { stageName: stage.name } : {}),
    ...(stage?.order !== undefined ? { order: stage.order } : {}),
  }
}

function enrichCurrentStage(record: CanonicalRecord, catalog: CrmPipelineCatalog): CanonicalRecord {
  const current = record.attributes.funnelStage
  if (!current) return record
  return {
    ...record,
    attributes: {
      ...record.attributes,
      funnelStage: { ...current, ...catalogMeta(catalog, current.pipelineId, current.stageId) },
    },
  }
}

function catalogRefreshDue(connection: Parameters<SuccessfulSyncHook>[0]['connection'], kind: Parameters<SuccessfulSyncHook>[0]['kind'], at: string) {
  const catalog = connection.config?.['pipelineCatalog']
  if (!Array.isArray(catalog) || catalog.length === 0 || kind !== 'incremental') return true
  const marker = connection.config?.['bitrixPipelineCatalogFetchedAt']
  if (typeof marker !== 'string') return true
  const fetchedAt = Date.parse(marker)
  const now = Date.parse(at)
  return !Number.isFinite(fetchedAt) || !Number.isFinite(now) || now - fetchedAt >= PIPELINE_CATALOG_REFRESH_MS
}

/** Bitrix24 funnel metadata/history enrichment for the production durable sync worker. */
export function createFunnelEnrichmentHook(options: {
  restEgress?: EgressPolicy
  restTransport?: RestTransport
  oauthClients?: OAuthClients
} = {}): SuccessfulSyncHook {
  const policy = options.restEgress ?? DEFAULT_EGRESS_POLICY
  return async ({ repo, connection, credentials, credentialStore, kind, job, ensureLease }) => {
    if (connection.config?.['template'] !== 'bitrix24') return
    const config = connection.config as unknown as RestConfig
    const fetchOptions: FetchOptions = {
      policy,
      ...(options.restTransport ? { transport: options.restTransport } : {}),
      ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
      ...(config.auth.kind === 'oauth2'
        ? { oauth: { key: `${repo.workspaceId}:${connection.id}`, store: credentialStore } }
        : {}),
    }

    let catalog = Array.isArray(connection.config?.['pipelineCatalog'])
      ? (connection.config!['pipelineCatalog'] as CrmPipelineCatalog)
      : []
    let catalogFetchedAt: string | undefined
    if (catalogRefreshDue(connection, kind, job.startedAt)) {
      try {
        const fresh = await fetchCatalog(config, credentials, fetchOptions)
        if (fresh.length) {
          catalog = fresh
          catalogFetchedAt = job.startedAt
        }
      } catch {
        // Optional provider metadata is fail-soft; raw stage ids and observed history remain valid.
      }
    }

    const historyMarker = connection.config?.['bitrixStageHistoryBackfilledAt']
    const needsHistory = kind !== 'incremental' || typeof historyMarker !== 'string'
    let providerHistory: Map<string, FunnelStageTransition[]> | null = null
    if (needsHistory) {
      try {
        providerHistory = await fetchHistory(config, credentials, catalog, fetchOptions)
      } catch {
        // The connection may lack permission for history; keep bounded observed history instead.
      }
    }

    // Provider calls above may take time. Fence immediately before mutating canonical rows.
    await ensureLease()
    const records = (await repo.listRecords()).filter(
      (record) => record.connectionId === connection.id && !record.deleted && record.attributes.funnelStage,
    )
    for (const snapshot of records) {
      // Merge enrichment onto the newest row visible at write time rather than restoring a stale snapshot.
      const original = (await repo.getRecordByRef(connection.id, snapshot.source)) ?? snapshot
      let record = catalog.length ? enrichCurrentStage(original, catalog) : original
      const native = providerHistory?.get(record.source.providerEntityId)
      if (native) {
        record = {
          ...record,
          attributes: {
            ...record.attributes,
            stageHistory: mergeHistory(native, record.attributes.stageHistory ?? []),
          },
        }
      }
      if (record !== original) await repo.saveRecord(record)
    }

    if (catalog.length || providerHistory || catalogFetchedAt) {
      await ensureLease()
      const latest = (await repo.getConnection(connection.id)) ?? connection
      await repo.saveConnection({
        ...latest,
        config: {
          ...(latest.config ?? {}),
          ...(catalog.length ? { pipelineCatalog: catalog } : {}),
          ...(catalogFetchedAt ? { bitrixPipelineCatalogFetchedAt: catalogFetchedAt } : {}),
          ...(providerHistory ? { bitrixStageHistoryBackfilledAt: job.startedAt } : {}),
        },
      })
    }
  }
}
