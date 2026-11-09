import {
  CANONICAL_TYPES,
  CAPABILITY_FOR_TYPE,
  OUTCOME_STATES,
  type CanonicalRecord,
  type CanonicalType,
  type Connection,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { parseRestConfig, REST_CONNECTOR_KEY } from '@aera/connector-rest'
import { windowFor } from './telegram-text'

/**
 * A generic Ask data plane over the existing canonical read model. It covers
 * every connected source with a validated connector declaration, while being
 * explicit about unsupported fields and unknown upstream token permissions.
 *
 * This is NOT a raw-document/proxy/LLM interface. In particular, a saved
 * connector configuration never grants an AI model access to provider records.
 */
export const ASK_SOURCE_LIMIT = 50
export const ASK_AGGREGATE_SCAN_LIMIT = 50_000
const CANONICAL_SET = new Set<string>(CANONICAL_TYPES)
const OUTCOME_SET = new Set<string>(OUTCOME_STATES)

function safeTimestamp(value: string | undefined): string | null {
  return typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
      ? value : null
}

export type AskConnectionCapability = {
  connectionId: string
  providerKey: string
  connectionStatus: Connection['health']['status']
  /** True means the SDK/config declares it, not that the owner's token can read it. */
  declaredCanonicalTypes: CanonicalType[]
  declaredResources: Array<{ resource: string; canonicalType: CanonicalType }>
  resourceConfig: 'validated' | 'invalid' | 'not_applicable'
  providerTokenPermissions: 'not_verified'
  fieldPermissions: 'not_verified'
  sourceReadCompleteness: 'not_verified'
  rawProviderReadInAsk: false
  externalWritesInAsk: false
  lastProviderReadAt: string | null
  lastCanonicalSyncAt: string | null
  lastErrorCode: string | null
}

export type AskSourceCapabilityInventory = {
  provenance: 'connection_registry_not_live_provider'
  workspaceId: string
  state: 'unverified' | 'partial'
  connectionCount: number
  returnedConnections: number
  truncated: boolean
  connections: AskConnectionCapability[]
}

function activeConnections(workspaceId: string, sources: readonly Connection[]): Connection[] {
  return sources
    .filter((source) => source.workspaceId === workspaceId &&
      source.health.status !== 'disconnected')
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** Lists declared capabilities for ALL configured integration families, not just REST. */
export function askSourceCapabilityInventory(
  workspaceId: string,
  connections: readonly Connection[],
): AskSourceCapabilityInventory {
  const active = activeConnections(workspaceId, connections)
  const visible = active.slice(0, ASK_SOURCE_LIMIT)
  return {
    provenance: 'connection_registry_not_live_provider',
    workspaceId,
    state: active.length > visible.length ? 'partial' : 'unverified',
    connectionCount: active.length,
    returnedConnections: visible.length,
    truncated: active.length > visible.length,
    connections: visible.map((connection) => {
      const capabilities = connection.capabilities ?? {}
      const declaredCanonicalTypes = CANONICAL_TYPES.filter(
        (type) => capabilities[CAPABILITY_FOR_TYPE[type]] === true,
      )
      let declaredResources: AskConnectionCapability['declaredResources'] = []
      let resourceConfig: AskConnectionCapability['resourceConfig'] = 'not_applicable'
      if (connection.providerKey === REST_CONNECTOR_KEY) {
        const parsed = parseRestConfig(connection.config ?? {})
        if (parsed.ok) {
          resourceConfig = 'validated'
          declaredResources = parsed.value.resources.map((resource) => ({
            resource: resource.key,
            canonicalType: resource.entityType,
          }))
        } else resourceConfig = 'invalid'
      }
      const lastErrorCode = connection.health.lastErrorCode
      return {
        connectionId: connection.id,
        providerKey: connection.providerKey,
        connectionStatus: connection.health.status,
        declaredCanonicalTypes,
        declaredResources,
        resourceConfig,
        providerTokenPermissions: 'not_verified' as const,
        fieldPermissions: 'not_verified' as const,
        sourceReadCompleteness: 'not_verified' as const,
        rawProviderReadInAsk: false as const,
        externalWritesInAsk: false as const,
        lastProviderReadAt: safeTimestamp(connection.health.lastApiSuccessAt),
        lastCanonicalSyncAt: safeTimestamp(connection.health.lastIncrementalSyncAt),
        lastErrorCode: typeof lastErrorCode === 'string' &&
          /^[A-Z][A-Z0-9_]{0,63}$/.test(lastErrorCode) ? lastErrorCode : null,
      }
    }),
  }
}

export type AskRecordAggregateArgs = {
  days?: 7 | 30 | 90
  connectionId?: string
  canonicalType?: CanonicalType
}

export type AskCanonicalAggregate = {
  workspaceId: string
  provenance: 'stored_canonical_records'
  /** This is only the business/observation time of stored rows, not provider transaction time. */
  timeBasis: 'occurredAt'
  period: { from: string; to: string }
  state: 'unverified' | 'partial'
  sourceCompletenessVerified: false
  moneyReconciled: false
  providerScopesVerified: false
  scannedRows: number
  scanLimit: number
  scanTruncated: boolean
  connectionsTruncated: boolean
  rows: Array<{
    connectionId: string
    canonicalType: CanonicalType
    observedRecords: number
    /** Only standardized outcome lifecycle statuses, never provider-native text. */
    canonicalStates: Partial<Record<(typeof OUTCOME_STATES)[number], number>>
  }>
  reason: 'STORED_ROWS_ONLY_NOT_PROVIDER_COMPLETENESS' | 'SCAN_LIMIT_REACHED'
}

export function validAskRecordAggregateArgs(value: unknown): value is AskRecordAggregateArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (entries.length > 3 ||
      entries.some(([key]) => !['days', 'connectionId', 'canonicalType'].includes(key)))
    return false
  const o = value as Record<string, unknown>
  return (o['days'] === undefined || o['days'] === 7 ||
          o['days'] === 30 || o['days'] === 90) &&
    (o['connectionId'] === undefined || (
      typeof o['connectionId'] === 'string' &&
      o['connectionId'].length > 0 && o['connectionId'].length <= 128 &&
      /^[A-Za-z0-9_-]+$/.test(o['connectionId']))) &&
    (o['canonicalType'] === undefined || (
      typeof o['canonicalType'] === 'string' &&
      CANONICAL_SET.has(o['canonicalType'])))
}

/**
 * Strictly aggregate stored facts. No display names, record IDs, identifiers,
 * cross-references, money, per-person amounts, native statuses or document body
 * can leave this function. No false zero for missing/unverified provider reads.
 */
export async function aggregateAskCanonicalRecords(input: {
  repo: WorkspaceRepository
  at: Date
  args: AskRecordAggregateArgs
  connections?: readonly Connection[]
}): Promise<AskCanonicalAggregate> {
  const workspace = await input.repo.getWorkspace()
  const window = windowFor(input.at, input.args.days ?? 30, workspace.entitlements.historyDays)
  const allActive = activeConnections(
    input.repo.workspaceId,
    input.connections ?? await input.repo.listConnections(),
  )
  const selected = input.args.connectionId
    ? allActive.filter((connection) => connection.id === input.args.connectionId)
    : allActive
  const connectionsTruncated = selected.length > ASK_SOURCE_LIMIT
  const visible = selected.slice(0, ASK_SOURCE_LIMIT)
  const ids = new Set(visible.map((connection) => connection.id))
  // The repository is tenant-scoped, but verify each row anyway: a malformed
  // cross-tenant record must not be counted or exposed in any result.
  const records: readonly CanonicalRecord[] = ids.size > 0
    ? await input.repo.listRecords() : []
  const cutoffFrom = Date.parse(window.period.from)
  const cutoffTo = Date.parse(window.period.to)
  const groups = new Map<string, AskCanonicalAggregate['rows'][number]>()
  const order: string[] = []
  let scannedRows = 0
  let scanTruncated = false
  for (const record of records) {
    // Ignore foreign rows *before* even counting the scan budget: a broken
    // underlying query must not leak another workspace's cardinality.
    if (record.workspaceId !== input.repo.workspaceId) continue
    if (scannedRows >= ASK_AGGREGATE_SCAN_LIMIT) { scanTruncated = true; break }
    scannedRows += 1
    if (record.deleted || !ids.has(record.connectionId) ||
        !CANONICAL_SET.has(record.canonicalType) ||
        (input.args.canonicalType && record.canonicalType !== input.args.canonicalType))
      continue
    const timestamp = Date.parse(record.occurredAt)
    if (!Number.isFinite(timestamp) || timestamp < cutoffFrom || timestamp >= cutoffTo)
      continue
    const key = JSON.stringify([record.connectionId, record.canonicalType])
    let group = groups.get(key)
    if (!group) {
      group = { connectionId: record.connectionId, canonicalType: record.canonicalType,
        observedRecords: 0, canonicalStates: {} }
      groups.set(key, group)
      order.push(key)
    }
    group.observedRecords += 1
    if (record.state && OUTCOME_SET.has(record.state)) {
      const state = record.state
      group.canonicalStates[state] = (group.canonicalStates[state] ?? 0) + 1
    }
  }
  const rows = order.map((key) => groups.get(key)!)
    .sort((a, b) => a.connectionId.localeCompare(b.connectionId) ||
      a.canonicalType.localeCompare(b.canonicalType))
  const partial = scanTruncated || connectionsTruncated
  return {
    workspaceId: input.repo.workspaceId,
    provenance: 'stored_canonical_records',
    timeBasis: 'occurredAt',
    period: window.period,
    state: partial ? 'partial' : 'unverified',
    sourceCompletenessVerified: false,
    moneyReconciled: false,
    providerScopesVerified: false,
    scannedRows,
    scanLimit: ASK_AGGREGATE_SCAN_LIMIT,
    scanTruncated,
    connectionsTruncated,
    rows,
    reason: scanTruncated ? 'SCAN_LIMIT_REACHED' :
      'STORED_ROWS_ONLY_NOT_PROVIDER_COMPLETENESS',
  }
}


/** Explicit metadata questions stay server-side; never turn an arbitrary prompt into SQL. */
export function asksForAskDataInventory(message: string): boolean {
  if (message.length > 500) return false
  return /(?:какие|какую|каковы|все|что).*?(?:данные|возможности).*?(?:доступ|чита|вид|интеграц|источник|систем)|(?:что|какие).*?(?:умеешь|можешь).*?(?:читать|видеть)|(?:what|which|all).*?(?:data|capabilit).*?(?:read|access|available|connect)|(?:what|which).*?(?:can you|can aera).*?(?:read|access)/iu.test(message)
}

export function asksForAskRecordCounts(message: string): boolean {
  if (message.length > 500) return false
  return /(?:сколько|количество|число|сводк|разбивк).*?(?:записей|записи|сущност|объектов|данных).*?(?:источник|интеграц|тип|систем|всех)|(?:record\s+counts?|count\s+(?:of\s+)?records?|records?\s+by\s+(?:type|source))/iu.test(message)
}

/** An explicitly supported period only, never an unbounded scan request. */
export function askRecordCountDays(message: string): 7 | 30 | 90 {
  const match = message.match(/(?:^|\D)(7|30|90)\s*(?:дн|день|дней|days?)/iu)
  return match?.[1] === '7' ? 7 : match?.[1] === '90' ? 90 : 30
}
