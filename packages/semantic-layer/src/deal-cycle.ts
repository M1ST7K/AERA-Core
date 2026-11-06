import { attribute } from '@aera/attribution'
import {
  computeDealCycle,
  DEFAULT_DEAL_CYCLE_POLICY,
  type DealCyclePolicy,
  type DealCycleReport,
} from '@aera/domain'
import { buildIdentityGraph } from '@aera/identity'
import type { WorkspaceRepository } from '@aera/ingestion'

/**
 * «Цикл сделки» for a workspace (#364). Channels come from the same identity graph and
 * attribution the dashboard uses, so a deal's channel agrees with its other numbers.
 */
export async function dealCycleWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date; days: number },
): Promise<DealCycleReport & { policy: DealCyclePolicy; isDefaultPolicy: boolean }> {
  const [connections, records, linkRules, decisions, stored] = await Promise.all([
    repo.listConnections(),
    repo.listRecords(),
    repo.listLinkRules(),
    repo.listPaymentDecisions(),
    repo.getDealCyclePolicy(),
  ])
  const live = new Set(
    connections
      .filter((connection) => connection.health.status !== 'disconnected')
      .map((connection) => connection.id),
  )
  const liveRecords = records.filter((record) => live.has(record.connectionId))
  const graph = buildIdentityGraph(liveRecords, linkRules, options.now.toISOString(), decisions)
  const attribution = attribute(graph)
  const channels = new Map<string, string>()
  for (const cluster of graph.clusters) {
    const attributed = attribution.byCluster.get(cluster.id)
    const source =
      attributed && attributed.attributionClass !== 'UNATTRIBUTED'
        ? attributed.channel.source.trim().toLowerCase()
        : ''
    if (source) for (const member of cluster.members) channels.set(member.id, source)
  }
  const policy = stored?.policy ?? DEFAULT_DEAL_CYCLE_POLICY
  return {
    ...computeDealCycle({
      records: liveRecords,
      policy,
      channelOf: (id) => channels.get(id) ?? null,
      now: options.now,
      days: options.days,
    }),
    policy,
    isDefaultPolicy: !stored,
  }
}
