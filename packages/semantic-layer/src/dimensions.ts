import { attribute, channelOfSession, type AttributionIndex } from '@aera/attribution'
import {
  isOutcomeBearing,
  type AnalyticsViewState,
  type CanonicalRecord,
  type Connection,
  type CrossConnectionLinkRule,
  type PaymentDecision,
  type FunnelFilterKey,
} from '@aera/domain'
import { buildIdentityGraph, type IdentityGraph } from '@aera/identity'

export type AnalyticsDimensionFilter = Pick<
  AnalyticsViewState,
  'connectionId' | 'channel' | 'funnelKey' | 'ownerId' | 'teamId'
>

export type DimensionLimitation = {
  code: 'TEAM_DIMENSION_ABSENT' | 'UNKNOWN_CONNECTION' | 'FILTER_APPLIED'
  dimension: 'team' | 'connection' | 'channel' | 'funnel' | 'owner'
}

export function dimensionFilterActive(filter: AnalyticsDimensionFilter | undefined): boolean {
  if (!filter) return false
  return Boolean(
    filter.connectionId || filter.channel || filter.funnelKey || filter.ownerId || filter.teamId,
  )
}

/**
 * Restrict canonical rows before metrics run. Team is not an ingested field, so that filter
 * yields an explicit empty slice rather than the unfiltered company totals. Unknown connection
 * ids do the same. Channel, owner, funnel and a known connection keep only matching records.
 */
export function restrictForDimensions(input: {
  connections: Connection[]
  records: CanonicalRecord[]
  linkRules: CrossConnectionLinkRule[]
  decisions?: PaymentDecision[]
  now: string
  filter: AnalyticsDimensionFilter
}): {
  connections: Connection[]
  records: CanonicalRecord[]
  limitations: DimensionLimitation[]
  conceal: boolean
} {
  const { filter } = input
  if (filter.teamId) {
    return {
      connections: input.connections,
      records: [],
      limitations: [{ code: 'TEAM_DIMENSION_ABSENT', dimension: 'team' }],
      conceal: true,
    }
  }

  let connections = input.connections
  let records = input.records
  const limitations: DimensionLimitation[] = []

  if (filter.connectionId) {
    const known = connections.some(
      (connection) =>
        connection.id === filter.connectionId && connection.health.status !== 'disconnected',
    )
    if (!known) {
      return {
        connections: [],
        records: [],
        limitations: [{ code: 'UNKNOWN_CONNECTION', dimension: 'connection' }],
        conceal: true,
      }
    }
    connections = connections.filter((connection) => connection.id === filter.connectionId)
    records = records.filter((record) => record.connectionId === filter.connectionId)
    limitations.push({ code: 'FILTER_APPLIED', dimension: 'connection' })
  }

  if (filter.channel || filter.ownerId || filter.funnelKey) {
    const graph = buildIdentityGraph(records, input.linkRules, input.now, input.decisions)
    const attribution = attribute(graph)
    const kept = new Set<string>()
    for (const record of records) {
      if (recordMatches(record, filter, graph, attribution)) kept.add(record.id)
    }
    for (const record of records) {
      if (record.canonicalType !== 'product_or_service' || record.deleted) continue
      const referenced = records.some(
        (other) =>
          kept.has(other.id) &&
          other.connectionId === record.connectionId &&
          other.relations.product?.providerEntityId === record.source.providerEntityId,
      )
      if (referenced) kept.add(record.id)
    }
    records = records.filter((record) => kept.has(record.id))
    if (filter.channel) limitations.push({ code: 'FILTER_APPLIED', dimension: 'channel' })
    if (filter.ownerId) limitations.push({ code: 'FILTER_APPLIED', dimension: 'owner' })
    if (filter.funnelKey) limitations.push({ code: 'FILTER_APPLIED', dimension: 'funnel' })
  }

  return { connections, records, limitations, conceal: false }
}

function recordMatches(
  record: CanonicalRecord,
  filter: AnalyticsDimensionFilter,
  graph: IdentityGraph,
  attribution: AttributionIndex,
): boolean {
  if (record.deleted) return false
  if (filter.funnelKey && !funnelMatch(record, filter.funnelKey)) return false
  if (filter.ownerId && !ownerIds(record, graph).includes(filter.ownerId)) return false
  if (filter.channel && channelOf(record, graph, attribution) !== filter.channel) return false
  return true
}

function funnelMatch(record: CanonicalRecord, key: FunnelFilterKey): boolean {
  if (key === 'sessions') return record.canonicalType === 'web_session'
  if (key === 'intents') return record.canonicalType === 'lead'
  if (key === 'committed')
    return isOutcomeBearing(record.canonicalType) && record.state === 'committed'
  if (key === 'completed')
    return isOutcomeBearing(record.canonicalType) && record.state === 'completed'
  return (
    record.canonicalType === 'payment' &&
    record.attributes.confirmed === true &&
    record.attributes.direction !== 'refund'
  )
}

function ownerIds(record: CanonicalRecord, graph: IdentityGraph): string[] {
  const ids = new Set<string>()
  const add = (candidate: CanonicalRecord) => {
    const staff = candidate.relations.staff?.providerEntityId
    if (staff) ids.add(staff)
    if (candidate.canonicalType === 'staff_member') ids.add(candidate.source.providerEntityId)
  }
  add(record)
  const clusterId = graph.clusterOfRecord.get(record.id)
  const cluster = clusterId ? graph.clusters.find((item) => item.id === clusterId) : undefined
  if (cluster) for (const member of cluster.members) add(member)
  return [...ids]
}

function channelOf(
  record: CanonicalRecord,
  graph: IdentityGraph,
  attribution: AttributionIndex,
): string | null {
  if (record.canonicalType === 'web_session') return channelOfSession(record).key
  if (record.canonicalType === 'lead')
    return attribution.byLead.get(record.id)?.channel.key ?? 'unattributed'
  if (isOutcomeBearing(record.canonicalType) || record.canonicalType === 'payment') {
    const clusterId = graph.clusterOfRecord.get(record.id)
    if (!clusterId) return 'unattributed'
    return attribution.byCluster.get(clusterId)?.channel.key ?? 'unattributed'
  }
  if (record.canonicalType === 'marketing_performance') {
    const utm = record.attributes.utm
    if (!utm?.source) return null
    return utm.medium ? `${utm.source} / ${utm.medium}` : utm.source
  }
  return null
}
