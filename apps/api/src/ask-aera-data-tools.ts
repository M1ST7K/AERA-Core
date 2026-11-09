import {
  CANONICAL_TYPES,
  CAPABILITY_FOR_TYPE,
  ASK_CANONICAL_FIELD_TYPES,
  type AskCanonicalField,
  OUTCOME_STATES,
  type CanonicalType,
  type Connection,
} from '@aera/domain'
import { MAX_CANONICAL_AGGREGATE_SOURCES, type WorkspaceRepository } from '@aera/ingestion'
import { parseRestConfig, REST_CONNECTOR_KEY } from '@aera/connector-rest'
import { windowFor } from './telegram-text'
import { safeAskRestResource } from './ask-aera-source-native'

/**
 * A generic Ask data plane over the existing canonical read model. It covers
 * every connected source with a validated connector declaration, while being
 * explicit about unsupported fields and unknown upstream token permissions.
 *
 * This is NOT a raw-document/proxy/LLM interface. In particular, a saved
 * connector configuration never grants an AI model access to provider records.
 */
export const ASK_SOURCE_LIMIT = MAX_CANONICAL_AGGREGATE_SOURCES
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
  /** Candidate STORED fields only. Not evidence of provider schema, grants or data. */
  firstPartyFieldCandidates: Array<{
    canonicalType: CanonicalType
    fields: AskCanonicalField[]
    purpose: 'first_party_answer'
    ownerConsentRequired: true
    fieldPresenceVerified: false
    modelDisclosureAllowed: false
  }>
  declaredResources: Array<{ resource: string; canonicalType: CanonicalType }>
  /** Read candidate for EACH declared provider resource, never verified scopes. */
  nativeReadCandidates: Array<{
    resourceKey: string
    canonicalType: CanonicalType
    execution: 'owner_consented_get_page' | 'adapter_needed'
    ownerConsentRequired: true
    providerTokenPermission: 'unknown'
    featureEnabled: 'not_verified'
    modelDisclosureAllowed: false
  }>
  nativeProviderStrategy: 'declared_rest_resources' | 'canonical_only_native_adapter'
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
  /** Use this ID as 'after' to read the next page; null is end-of-list. */
  nextAfter: string | null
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
  after?: string,
): AskSourceCapabilityInventory {
  const active = activeConnections(workspaceId, connections)
  const remaining = after ? active.filter((source) => source.id > after) : active
  const visible = remaining.slice(0, ASK_SOURCE_LIMIT)
  const truncated = remaining.length > visible.length
  return {
    provenance: 'connection_registry_not_live_provider',
    workspaceId,
    state: truncated ? 'partial' : 'unverified',
    connectionCount: active.length,
    returnedConnections: visible.length,
    truncated,
    nextAfter: truncated ? visible[visible.length - 1]!.id : null,
    connections: visible.map((connection) => {
      const declaredCanonicalTypes = CANONICAL_TYPES.filter(
        (type) => connection.capabilities?.[CAPABILITY_FOR_TYPE[type]] === true,
      )
      let declaredResources: AskConnectionCapability['declaredResources'] = []
      let nativeReadCandidates: AskConnectionCapability['nativeReadCandidates'] = []
      let resourceConfig: AskConnectionCapability['resourceConfig'] = 'not_applicable'
      if (connection.providerKey === REST_CONNECTOR_KEY) {
        const parsed = parseRestConfig(connection.config ?? {})
        if (parsed.ok) {
          resourceConfig = 'validated'
          declaredResources = parsed.value.resources.map((resource) => ({
            resource: resource.key,
            canonicalType: resource.entityType,
          }))
          nativeReadCandidates = parsed.value.resources.map((resource) => ({
            resourceKey: resource.key,
            canonicalType: resource.entityType,
            execution: safeAskRestResource(resource) &&
              !['token_exchange', 'body_template'].includes(parsed.value.auth.kind)
              ? 'owner_consented_get_page' as const
              : 'adapter_needed' as const,
            ownerConsentRequired: true as const,
            providerTokenPermission: 'unknown' as const,
            featureEnabled: 'not_verified' as const,
            modelDisclosureAllowed: false as const,
          }))
        } else resourceConfig = 'invalid'
      }
      const lastErrorCode = connection.health.lastErrorCode
      return {
        connectionId: connection.id,
        providerKey: connection.providerKey,
        connectionStatus: connection.health.status,
        declaredCanonicalTypes,
        firstPartyFieldCandidates: declaredCanonicalTypes.map((type) => ({
          canonicalType: type,
          fields: (Object.keys(ASK_CANONICAL_FIELD_TYPES) as AskCanonicalField[])
            .filter((field) =>
              (ASK_CANONICAL_FIELD_TYPES[field] as readonly string[]).includes(type)),
          purpose: 'first_party_answer' as const,
          ownerConsentRequired: true as const,
          fieldPresenceVerified: false as const,
          modelDisclosureAllowed: false as const,
        })),
        declaredResources,
        nativeReadCandidates,
        nativeProviderStrategy: connection.providerKey === REST_CONNECTOR_KEY
          ? 'declared_rest_resources' as const : 'canonical_only_native_adapter' as const,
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
  /** Keyset cursor over active source IDs for multi-page coverage. */
  after?: string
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
  countedRecords: number
  connectionsTruncated: boolean
  nextAfter: string | null
  rows: Array<{
    connectionId: string
    canonicalType: CanonicalType
    observedRecords: number
    /** Only standardized outcome lifecycle statuses, never provider-native text. */
    canonicalStates: Partial<Record<(typeof OUTCOME_STATES)[number], number>>
  }>
  reason: 'STORED_ROWS_ONLY_NOT_PROVIDER_COMPLETENESS'
}

export function validAskRecordAggregateArgs(value: unknown): value is AskRecordAggregateArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (entries.length > 4 ||
      entries.some(([key]) => !['days', 'connectionId', 'canonicalType', 'after'].includes(key)))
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
      CANONICAL_SET.has(o['canonicalType']))) &&
    (o['after'] === undefined || (
      typeof o['after'] === 'string' &&
      o['after'].length > 0 && o['after'].length <= 128 &&
      /^[A-Za-z0-9_-]+$/.test(o['after']))) &&
    !(o['after'] !== undefined && o['connectionId'] !== undefined)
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
    : input.args.after
      ? allActive.filter((connection) => connection.id > input.args.after!)
      : allActive
  const connectionsTruncated = selected.length > ASK_SOURCE_LIMIT
  const visible = selected.slice(0, ASK_SOURCE_LIMIT)
  const ids = new Set(visible.map((connection) => connection.id))
  // The repository contract applies workspace/connection/type/time filters inside
  // PostgreSQL or the in-memory store. No raw canonical records are materialized
  // in Ask; the only results are numerical counts and canonical lifecycle states.
  const counts = ids.size > 0
    ? await input.repo.aggregateCanonicalRecords({
        connectionIds: [...ids],
        from: window.period.from,
        to: window.period.to,
        ...(input.args.canonicalType ? { canonicalType: input.args.canonicalType } : {}),
      })
    : []
  const groups = new Map<string, AskCanonicalAggregate['rows'][number]>()
  let countedRecords = 0
  for (const row of counts) {
    // Defence in depth against a buggy/compromised store implementation.
    if (!ids.has(row.connectionId) || !CANONICAL_SET.has(row.canonicalType) ||
        (input.args.canonicalType && row.canonicalType !== input.args.canonicalType) ||
        !Number.isSafeInteger(row.observedRecords) || row.observedRecords < 1)
      continue
    const key = JSON.stringify([row.connectionId, row.canonicalType])
    let group = groups.get(key)
    if (!group) {
      group = { connectionId: row.connectionId, canonicalType: row.canonicalType,
        observedRecords: 0, canonicalStates: {} }
      groups.set(key, group)
    }
    group.observedRecords += row.observedRecords
    countedRecords += row.observedRecords
    if (row.state && OUTCOME_SET.has(row.state)) {
      group.canonicalStates[row.state] =
        (group.canonicalStates[row.state] ?? 0) + row.observedRecords
    }
  }
  const rows = [...groups.values()].sort((a, b) =>
    a.connectionId.localeCompare(b.connectionId) ||
    a.canonicalType.localeCompare(b.canonicalType))
  return {
    workspaceId: input.repo.workspaceId,
    provenance: 'stored_canonical_records',
    timeBasis: 'occurredAt',
    period: window.period,
    state: connectionsTruncated ? 'partial' : 'unverified',
    sourceCompletenessVerified: false,
    moneyReconciled: false,
    providerScopesVerified: false,
    countedRecords,
    connectionsTruncated,
    nextAfter: connectionsTruncated ? visible[visible.length - 1]!.id : null,
    rows,
    reason: 'STORED_ROWS_ONLY_NOT_PROVIDER_COMPLETENESS',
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
