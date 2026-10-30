import {
  createRestClient,
  readPath,
  scalarString,
  type EgressPolicy,
  type RestConfig,
  type RestResource,
  type RestTransport,
} from '@aera/connector-rest'
import type { OutcomeState } from '@aera/domain'

export type CrmPipelineCatalog = Array<{
  id: string
  name: string
  order: number
  stages: Array<{ id: string; name: string; order: number; state?: OutcomeState }>
}>

type FetchOptions = {
  policy: EgressPolicy
  transport?: RestTransport
}

const metadataResource = (key: string, path: string, query: Record<string, string>): RestResource => ({
  key,
  entityType: 'opportunity',
  path,
  query,
  responseRoot: 'result',
  pagination: { kind: 'none' },
  pageSize: 50,
  timeoutMs: 15_000,
  idPath: 'ID',
})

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
  if (full === 'process' || compact === 'P') return 'qualified'
  return undefined
}

function stageIdOf(value: unknown, categoryId: number): string | null {
  const raw = scalarString(value)
  if (!raw) return null
  if (categoryId <= 0) return raw
  const prefix = `C${categoryId}:`
  return raw.startsWith(prefix) && raw.length > prefix.length ? raw.slice(prefix.length) : raw
}

/**
 * Reads Bitrix24's provider-owned deal funnel directory before the initial sync.
 * The same hardened REST client/auth/egress path as the data connector is used. Only public
 * stage metadata is returned; the webhook secret never leaves the request client.
 */
export async function fetchBitrix24PipelineCatalog(
  config: RestConfig,
  credentials: Readonly<Record<string, string>>,
  options: FetchOptions,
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
  if (!Array.isArray(rawCategories)) throw new Error('Bitrix24 category response has no categories')

  const categories = rawCategories
    .slice(0, 50)
    .flatMap((row, index) => {
      const id = Number(scalarString(readPath(row, 'id')))
      const name = scalarString(readPath(row, 'name'))
      if (!Number.isSafeInteger(id) || id < 0 || !name) return []
      return [{ id, name: name.slice(0, 120), order: finiteOrder(readPath(row, 'sort'), index) }]
    })
    .sort((a, b) => a.order - b.order || a.id - b.id)

  const result: CrmPipelineCatalog = []
  for (const [pipelineIndex, category] of categories.entries()) {
    const entityId = category.id === 0 ? 'DEAL_STAGE' : `DEAL_STAGE_${category.id}`
    const response = await client.request(
      metadataResource('deal_stages', '/crm.status.list.json', {
        'order[SORT]': 'ASC',
        'filter[ENTITY_ID]': entityId,
      }),
      credentials,
      null,
    )
    const rows = readPath(response.body, 'result')
    if (!Array.isArray(rows)) throw new Error(`Bitrix24 status response has no result for ${entityId}`)
    const stages = rows
      .slice(0, 200)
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
    result.push({
      id: category.id === 0 ? 'default' : String(category.id),
      name: category.name,
      order: Number.isFinite(category.order) ? category.order : pipelineIndex,
      stages,
    })
  }
  return result
}
