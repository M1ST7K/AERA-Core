import { ConnectorError, type ConnectorCredentials, type OAuthClients } from '@aera/connector-sdk'
import type { FunnelStageTransition, OutcomeState } from '@aera/domain'
import type { RestConfig, RestResource } from './config'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { parseTimestamp } from './extract'
import { readPath, scalarString } from './paths'
import { createRestClient, type RestOAuthContext, type RestTransport } from './connector'

export type RestCrmPipelineCatalog = Array<{
  id: string
  name: string
  order: number
  stages: Array<{ id: string; name: string; order: number; state?: OutcomeState }>
}>

export type RestFunnelProvider = {
  fetchCatalog: (
    credentials: ConnectorCredentials,
    oauth?: RestOAuthContext,
  ) => Promise<RestCrmPipelineCatalog>
  fetchHistory: (
    credentials: ConnectorCredentials,
    catalog: RestCrmPipelineCatalog,
    oauth?: RestOAuthContext,
  ) => Promise<Map<string, FunnelStageTransition[]>>
}

export type RestFunnelProviderFactory = (
  config: RestConfig,
  options?: {
    restEgress?: EgressPolicy
    restTransport?: RestTransport
    oauthClients?: OAuthClients
  },
) => RestFunnelProvider | null

const MAX_CATEGORIES = 50
const MAX_STAGES_PER_PIPELINE = 200
const MAX_HISTORY_ROWS = 50_000
const HISTORY_PAGE_SIZE = 50
const MAX_STAGE_HISTORY = 100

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

function catalogLookup(catalog: RestCrmPipelineCatalog) {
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

/**
 * Optional CRM funnel metadata/history support for REST presets. Provider detection and method
 * names stay in this connector package; callers only see a generic catalog/history interface.
 */
export const createRestFunnelProvider: RestFunnelProviderFactory = (config, options = {}) => {
  if (config.template !== 'bitrix24') return null
  const client = createRestClient({
    config,
    policy: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ...(options.restTransport ? { transport: options.restTransport } : {}),
    ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
  })

  const fetchCatalog: RestFunnelProvider['fetchCatalog'] = async (credentials, oauth) => {
    const categoriesResponse = await client.request(
      resource('deal_categories', '/crm.category.list.json', { entityTypeId: '2' }),
      credentials,
      null,
      undefined,
      undefined,
      oauth,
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

    const result: RestCrmPipelineCatalog = []
    for (const category of categories) {
      const entityId = category.id === 'default' ? 'DEAL_STAGE' : `DEAL_STAGE_${category.id}`
      const response = await client.request(
        resource('deal_stages', '/crm.status.list.json', {
          'order[SORT]': 'ASC',
          'filter[ENTITY_ID]': entityId,
        }),
        credentials,
        null,
        undefined,
        undefined,
        oauth,
      )
      const rows = readPath(response.body, 'result')
      if (!Array.isArray(rows)) schema(`Bitrix24 status response has no result for ${entityId}`)
      if (rows.length > MAX_STAGES_PER_PIPELINE)
        schema(`Bitrix24 returned too many stages for ${entityId}`)
      const stages = rows
        .flatMap((row, index) => {
          const id = stageIdOf(readPath(row, 'STATUS_ID'), category.id)
          const name = scalarString(readPath(row, 'NAME'))
          if (!id || !name) return []
          const state = stageState(row)
          return [
            {
              id,
              name: name.slice(0, 120),
              order: finiteOrder(readPath(row, 'SORT'), index),
              ...(state ? { state } : {}),
            },
          ]
        })
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      result.push({ ...category, stages })
    }
    return result
  }

  const fetchHistory: RestFunnelProvider['fetchHistory'] = async (
    credentials,
    catalog,
    oauth,
  ) => {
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
      const response = await client.request(
        historyResource,
        credentials,
        { offset },
        undefined,
        undefined,
        oauth,
      )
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

  return { fetchCatalog, fetchHistory }
}
