import { ConnectorError } from '@aera/connector-sdk'
import {
  createRestClient,
  parseTimestamp,
  readPath,
  scalarString,
  type EgressPolicy,
  type RestConfig,
  type RestResource,
  type RestTransport,
} from '@aera/connector-rest'
import type { FunnelStageTransition, OutcomeState } from '@aera/domain'

export type CrmPipelineCatalog = Array<{
  id: string
  name: string
  order: number
  stages: Array<{ id: string; name: string; order: number; state?: OutcomeState }>
}>

export type Bitrix24DealStageHistory = Map<string, FunnelStageTransition[]>

export type Bitrix24FunnelFetchOptions = {
  policy: EgressPolicy
  transport?: RestTransport
}

const MAX_CATEGORIES = 50
const MAX_STAGES_PER_PIPELINE = 200
const MAX_HISTORY_ROWS = 50_000
const HISTORY_PAGE_SIZE = 50

const metadataResource = (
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
  // Bitrix P/process only means "not final"; it does not distinguish created from qualified.
  return undefined
}

function pipelineIdOf(category: unknown): string | null {
  const raw = scalarString(category)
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

/** Reads Bitrix24's provider-owned deal funnel directory using the hardened REST client. */
export async function fetchBitrix24PipelineCatalog(
  config: RestConfig,
  credentials: Readonly<Record<string, string>>,
  options: Bitrix24FunnelFetchOptions,
): Promise<CrmPipelineCatalog> {
  if (config.template !== 'bitrix24') return []
  const client = createRestClient({
    config,
    policy: options.policy,
    ...(options.transport ? { transport: options.transport } : {}),
  })
  const categoriesResponse = await client.request(
    metadataResource('deal_categories', '/crm.category.list.json', { entityTypeId: '2' }),
    credentials,
    null,
  )
  const rawCategories = readPath(categoriesResponse.body, 'result.categories')
  if (!Array.isArray(rawCategories)) schema('Bitrix24 category response has no categories')
  if (rawCategories.length > MAX_CATEGORIES) schema('Bitrix24 returned too many deal categories')

  const categories = rawCategories
    .flatMap((row, index) => {
      const pipelineId = pipelineIdOf(readPath(row, 'id'))
      const name = scalarString(readPath(row, 'name'))
      if (!pipelineId || !name) return []
      return [
        {
          id: pipelineId,
          name: name.slice(0, 120),
          order: finiteOrder(readPath(row, 'sort'), index),
        },
      ]
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  const result: CrmPipelineCatalog = []
  for (const category of categories) {
    const entityId = category.id === 'default' ? 'DEAL_STAGE' : `DEAL_STAGE_${category.id}`
    const response = await client.request(
      metadataResource('deal_stages', '/crm.status.list.json', {
        'order[SORT]': 'ASC',
        'filter[ENTITY_ID]': entityId,
      }),
      credentials,
      null,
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

/**
 * Imports native deal stage history. It returns nothing partial: an oversized or malformed
 * response fails the enrichment so analytics can safely keep the existing observed fallback.
 */
export async function fetchBitrix24DealStageHistory(
  config: RestConfig,
  credentials: Readonly<Record<string, string>>,
  catalog: CrmPipelineCatalog,
  options: Bitrix24FunnelFetchOptions,
): Promise<Bitrix24DealStageHistory> {
  if (config.template !== 'bitrix24') return new Map()
  const client = createRestClient({
    config,
    policy: options.policy,
    ...(options.transport ? { transport: options.transport } : {}),
  })
  const resource = metadataResource(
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
    const response = await client.request(resource, credentials, { offset })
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
      const transition: FunnelStageTransition = {
        pipelineId,
        stageId,
        observedAt,
        evidence: 'provider',
        ...(meta?.pipelineName ? { pipelineName: meta.pipelineName } : {}),
        ...(meta?.stageName ? { stageName: meta.stageName } : {}),
        ...(meta?.order !== undefined ? { order: meta.order } : {}),
      }
      const list = grouped.get(ownerId) ?? []
      list.push(transition)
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
    grouped.set(ownerId, deduped.slice(-100))
  }
  return grouped
}
