/** Saved analytics views, annotations and explorer module order. Persisted per workspace. */

export const EXPLORER_MODULES = [
  'metrics',
  'channels',
  'connections',
  'products',
  'daily',
  'funnel',
  'incidents',
  'annotations',
] as const
export type ExplorerModuleId = (typeof EXPLORER_MODULES)[number]

export const EXPLORER_GRAINS = ['day', 'week', 'month'] as const
export type ExplorerGrain = (typeof EXPLORER_GRAINS)[number]

export const EXPLORER_SORTS = ['channel', 'intents', 'verifiedRevenue', 'completed'] as const
export type ExplorerSort = (typeof EXPLORER_SORTS)[number]

export const FUNNEL_FILTER_KEYS = ['sessions', 'intents', 'committed', 'completed', 'paid'] as const
export type FunnelFilterKey = (typeof FUNNEL_FILTER_KEYS)[number]

export const ANALYTICS_VIEW_VISIBILITIES = ['personal', 'shared'] as const
export type AnalyticsViewVisibility = (typeof ANALYTICS_VIEW_VISIBILITIES)[number]

export type ExplorerModuleOrder = { id: ExplorerModuleId; order: number }

export type AnalyticsViewState = {
  periodDays: 7 | 14 | 30 | 90
  connectionId: string | null
  channel: string | null
  funnelKey: FunnelFilterKey | null
  ownerId: string | null
  teamId: string | null
  grain: ExplorerGrain
  sort: ExplorerSort
  direction: 'asc' | 'desc'
  modules: ExplorerModuleOrder[]
}

export type AnalyticsView = {
  id: string
  workspaceId: string
  ownerUserId: string
  name: string
  visibility: AnalyticsViewVisibility
  isDefault: boolean
  version: number
  state: AnalyticsViewState
  createdAt: string
  updatedAt: string
}

export type AnalyticsAnnotation = {
  id: string
  workspaceId: string
  authorUserId: string
  metricKey: string | null
  periodFrom: string
  periodTo: string
  body: string
  createdAt: string
}

export function defaultExplorerModules(): ExplorerModuleOrder[] {
  return EXPLORER_MODULES.map((id, order) => ({ id, order }))
}

export function emptyAnalyticsViewState(periodDays: 7 | 14 | 30 | 90 = 30): AnalyticsViewState {
  return {
    periodDays,
    connectionId: null,
    channel: null,
    funnelKey: null,
    ownerId: null,
    teamId: null,
    grain: 'day',
    sort: 'channel',
    direction: 'desc',
    modules: defaultExplorerModules(),
  }
}

const ID = /^[A-Za-z0-9_-]{1,80}$/
// eslint-disable-next-line no-control-regex
const NAME = /^[^\u0000-\u001f]{1,80}$/

export function parseExplorerModules(value: unknown): ExplorerModuleOrder[] | null {
  if (!Array.isArray(value) || value.length !== EXPLORER_MODULES.length) return null
  const seen = new Set<string>()
  const modules: ExplorerModuleOrder[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return null
    const id = (item as { id?: unknown }).id
    const order = (item as { order?: unknown }).order
    if (typeof id !== 'string' || !(EXPLORER_MODULES as readonly string[]).includes(id)) return null
    if (typeof order !== 'number' || !Number.isInteger(order) || order < 0 || order > 7) return null
    if ('w' in item || 'h' in item || 'width' in item || 'height' in item) return null
    if (seen.has(id)) return null
    seen.add(id)
    modules.push({ id: id as ExplorerModuleId, order })
  }
  if (seen.size !== EXPLORER_MODULES.length) return null
  return modules.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

export function parseAnalyticsViewState(value: unknown): AnalyticsViewState | null {
  if (!value || typeof value !== 'object') return null
  const body = value as Record<string, unknown>
  const periodDays = body.periodDays
  if (periodDays !== 7 && periodDays !== 14 && periodDays !== 30 && periodDays !== 90) return null
  const nullableId = (key: string) => {
    const field = body[key]
    if (field === null) return null
    if (typeof field !== 'string' || !ID.test(field)) return undefined
    return field
  }
  const labelId = (field: unknown) => {
    if (field === null) return null
    if (
      typeof field !== 'string' ||
      field.length < 1 ||
      field.length > 120 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f]/.test(field)
    )
      return undefined
    return field
  }
  const connectionId = nullableId('connectionId')
  const channel = body.channel
  const ownerId = labelId(body.ownerId)
  const teamId = labelId(body.teamId)
  if (connectionId === undefined || ownerId === undefined || teamId === undefined) return null
  if (
    channel !== null &&
    (typeof channel !== 'string' || channel.length < 1 || channel.length > 120)
  )
    return null
  const funnelKey = body.funnelKey
  if (
    funnelKey !== null &&
    (typeof funnelKey !== 'string' ||
      !(FUNNEL_FILTER_KEYS as readonly string[]).includes(funnelKey))
  )
    return null
  if (
    typeof body.grain !== 'string' ||
    !(EXPLORER_GRAINS as readonly string[]).includes(body.grain)
  )
    return null
  if (typeof body.sort !== 'string' || !(EXPLORER_SORTS as readonly string[]).includes(body.sort))
    return null
  if (body.direction !== 'asc' && body.direction !== 'desc') return null
  const modules = parseExplorerModules(body.modules)
  if (!modules) return null
  return {
    periodDays,
    connectionId,
    channel: channel as string | null,
    funnelKey: funnelKey as FunnelFilterKey | null,
    ownerId,
    teamId,
    grain: body.grain as ExplorerGrain,
    sort: body.sort as ExplorerSort,
    direction: body.direction,
    modules,
  }
}

export const EXPLAIN_RECORD_CAP = 500

export type ExplainedRecord = {
  id: string
  connectionId: string
  canonicalType: string
  occurredAt: string
  label: string | null
  revenueType: string | null
  /** Integer minor units of this row's own revenue type. Never a blend of revenue types. */
  amountMinor: number | null
  currency: string | null
  contribution: 'included' | 'excluded'
  exclusionReason: string | null
  /** -1 when the row lowers the metric (a refund inside net revenue). */
  sign: 1 | -1
  /** Attribution channel key, `unattributed`, or null where channels do not apply. */
  channel: string | null
  /** Resolved outcome or lead state, when the record has one. */
  state: string | null
  source: { provider: string; providerEntityType: string; providerEntityId: string }
}

export function parseAnalyticsViewName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return NAME.test(name) ? name : null
}
