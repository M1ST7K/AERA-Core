import { attribute } from '@aera/attribution'
import { buildDataQualityReport, degradedMetricKeys, type DataQualityReport } from '@aera/data-quality'
import {
  policyFromSuggestions,
  suggestAuthority,
  type Connection,
  type Period,
  type SourceAuthorityPolicy,
  type Workspace,
} from '@aera/domain'
import { buildIdentityGraph } from '@aera/identity'
import type { WorkspaceRepository } from '@aera/ingestion'
import { evaluateInsights, type Insight } from '@aera/insights'
import { analyze, type Analysis } from '@aera/metrics'

export type WorkspaceAnalysis = {
  workspace: Workspace
  connections: Connection[]
  policy: SourceAuthorityPolicy
  current: Analysis
  comparison: Analysis
  dataQuality: DataQualityReport
  insights: Insight[]
}

const DAY_MS = 86_400_000

/** Default period: last N full days ending now, compared with the preceding N days. */
export function defaultPeriods(now: Date, days = 30): { period: Period; comparison: Period } {
  const to = now.getTime()
  const from = to - days * DAY_MS
  return {
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    comparison: { from: new Date(from - days * DAY_MS).toISOString(), to: new Date(from).toISOString() },
  }
}

export async function resolvePolicy(repo: WorkspaceRepository, connections: Connection[]): Promise<SourceAuthorityPolicy> {
  const stored = await repo.getAuthority()
  if (stored) return stored
  return policyFromSuggestions(repo.workspaceId, suggestAuthority(connections))
}

/**
 * The semantic layer: the only path from canonical data to numbers shown to users or to the
 * future AI analyst (blueprint §43). Everything here is deterministic and provider-agnostic.
 */
export async function analyzeWorkspace(
  repo: WorkspaceRepository,
  options: { period: Period; comparison: Period; now: Date },
): Promise<WorkspaceAnalysis> {
  const [workspace, connections, records, linkRules, persistedIssues] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
    repo.listLinkRules(),
    repo.listDataQualityIssues(),
  ])
  const policy = await resolvePolicy(repo, connections)
  const graph = buildIdentityGraph(records, linkRules, options.now.toISOString())
  const attribution = attribute(graph)
  const input = {
    workspace,
    connections,
    policy,
    records,
    graph,
    attribution,
    degradedMetricKeys: degradedMetricKeys(persistedIssues),
    now: options.now,
  }
  const current = analyze(input, options.period)
  const comparison = analyze(input, options.comparison)
  const dataQuality = buildDataQualityReport(persistedIssues, { workspaceId: workspace.id, connections, analysis: current, now: options.now })
  const insights = evaluateInsights({ current, comparison, connections, issues: persistedIssues, now: options.now })
  return { workspace, connections, policy, current, comparison, dataQuality, insights }
}
