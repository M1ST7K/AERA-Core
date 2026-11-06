import { attribute, type AttributionIndex } from '@aera/attribution'
import { isOutcomeBearing, type CanonicalRecord, type Connection } from '@aera/domain'
import { buildIdentityGraph, type IdentityGraph } from '@aera/identity'
import type { WorkspaceRepository } from '@aera/ingestion'

/**
 * «Аудит сквозной цепочки» (#365): how much of the deal flow can be traced back to a source. A
 * data-quality signal only: it never changes a revenue number. A check AERA cannot run (no web
 * analytics, no ad cabinet) is `not_checked`, never 0 %. Examples are record ids, never PII.
 */

export const CHAIN_AUDIT_EXAMPLES = 5
export const CHAIN_AUDIT_THRESHOLDS = { warning: 0.2, critical: 0.5 } as const

export type ChainCheckKey =
  | 'no_source'
  | 'no_client_id'
  | 'utm_lost'
  | 'utm_not_set'
  | 'campaign_mismatch'
  | 'duplicate_deals'
  | 'duplicate_contacts'

export type ChainCheckStatus = 'ok' | 'warning' | 'critical' | 'not_checked'

export type ChainCheck = {
  key: ChainCheckKey
  status: ChainCheckStatus
  numerator: number | null
  denominator: number | null
  /** numerator / denominator, 0..1; null when not checked or nothing to check. */
  share: number | null
  examples: string[]
  /** Why the check did not run. */
  notCheckedReason: 'no_outcomes' | 'no_web_analytics' | 'no_ad_source' | 'no_leads' | null
}

export type ChainAuditConnectionRow = {
  connectionId: string
  displayName: string
  outcomes: number
  withoutSource: number
}

export type ChainAudit = {
  period: { from: string; to: string }
  outcomes: number
  checks: ChainCheck[]
  /** The worst status among the checks that ran; `not_checked` when none ran. */
  status: ChainCheckStatus
  byConnection: ChainAuditConnectionRow[]
}

const DAY = 86_400_000
const NOT_SET = new Set(['', '(not set)', 'not set', '(none)', 'none', 'undefined', 'null'])

function statusOf(share: number | null): ChainCheckStatus {
  if (share === null) return 'ok'
  if (share >= CHAIN_AUDIT_THRESHOLDS.critical) return 'critical'
  if (share >= CHAIN_AUDIT_THRESHOLDS.warning) return 'warning'
  return 'ok'
}

function check(
  key: ChainCheckKey,
  hits: readonly string[],
  denominator: number,
  /** Some checks (duplicates) are a problem from a single case on. */
  anyIsWarning = false,
): ChainCheck {
  const share = denominator > 0 ? hits.length / denominator : null
  const status =
    anyIsWarning && hits.length > 0 && statusOf(share) === 'ok' ? 'warning' : statusOf(share)
  return {
    key,
    status,
    numerator: hits.length,
    denominator,
    share: share === null ? null : Math.round(share * 1000) / 1000,
    examples: [...hits].sort().slice(0, CHAIN_AUDIT_EXAMPLES),
    notCheckedReason: null,
  }
}

const skipped = (key: ChainCheckKey, reason: ChainCheck['notCheckedReason']): ChainCheck => ({
  key,
  status: 'not_checked',
  numerator: null,
  denominator: null,
  share: null,
  examples: [],
  notCheckedReason: reason,
})

const RANK: Record<ChainCheckStatus, number> = { not_checked: 0, ok: 1, warning: 2, critical: 3 }

export function chainAudit(input: {
  graph: IdentityGraph
  attribution: AttributionIndex
  connections: readonly Connection[]
  now: Date
  days: number
}): ChainAudit {
  const to = input.now.getTime()
  const from = to - input.days * DAY
  const records = [...input.graph.records.values()].filter((record) => !record.deleted)
  const inPeriod = (record: CanonicalRecord) => {
    const at = Date.parse(record.occurredAt)
    return at > from && at <= to
  }
  const live = input.connections.filter((connection) => connection.health.status !== 'disconnected')
  const hasWeb = live.some((connection) => connection.capabilities.webSessions)
  const hasAds = live.some((connection) => connection.capabilities.adSpend)

  const clusters = input.graph.clusters.filter((cluster) =>
    cluster.members.some((member) => isOutcomeBearing(member.canonicalType) && inPeriod(member)),
  )
  const outcomeId = (cluster: (typeof clusters)[number]) =>
    [...cluster.members]
      .filter((m) => isOutcomeBearing(m.canonicalType))
      .sort((a, b) => a.id.localeCompare(b.id))[0]!.id
  const unattributed = (clusterId: string) => {
    const attributed = input.attribution.byCluster.get(clusterId)
    return !attributed || attributed.attributionClass === 'UNATTRIBUTED'
  }

  const checks: ChainCheck[] = []
  if (clusters.length === 0) {
    for (const key of ['no_source', 'no_client_id', 'utm_lost'] as const)
      checks.push(skipped(key, 'no_outcomes'))
  } else {
    checks.push(
      check(
        'no_source',
        clusters.filter((cluster) => unattributed(cluster.id)).map(outcomeId),
        clusters.length,
      ),
    )
    checks.push(
      hasWeb
        ? check(
            'no_client_id',
            clusters
              .filter(
                (cluster) =>
                  !cluster.sessionLinks.some((link) => link.method === 'analytics_client_id'),
              )
              .map(outcomeId),
            clusters.length,
          )
        : skipped('no_client_id', 'no_web_analytics'),
    )
    // A lead captured UTM, yet the deal it became has no source: the label was lost on the way.
    const withLeadUtm = clusters.filter((cluster) =>
      cluster.leadIds.some((id) => input.graph.records.get(id)?.attributes.utm?.source),
    )
    checks.push(
      withLeadUtm.length === 0
        ? skipped('utm_lost', 'no_leads')
        : check(
            'utm_lost',
            withLeadUtm.filter((cluster) => unattributed(cluster.id)).map(outcomeId),
            withLeadUtm.length,
          ),
    )
  }

  const sessions = records.filter((r) => r.canonicalType === 'web_session' && inPeriod(r))
  const tagged = sessions.filter(
    (s) => s.attributes.utm && Object.keys(s.attributes.utm).length > 0,
  )
  checks.push(
    !hasWeb
      ? skipped('utm_not_set', 'no_web_analytics')
      : check(
          'utm_not_set',
          tagged
            .filter((s) => NOT_SET.has((s.attributes.utm?.source ?? '').trim().toLowerCase()))
            .map((s) => s.id),
          tagged.length,
        ),
  )

  if (!hasAds || !hasWeb) {
    checks.push(skipped('campaign_mismatch', hasAds ? 'no_web_analytics' : 'no_ad_source'))
  } else {
    const known = new Set<string>()
    for (const row of records)
      if (row.canonicalType === 'marketing_performance') {
        if (row.attributes.campaignId) known.add(row.attributes.campaignId.trim().toLowerCase())
        if (row.attributes.campaignName) known.add(row.attributes.campaignName.trim().toLowerCase())
        if (row.attributes.utm?.campaign)
          known.add(row.attributes.utm.campaign.trim().toLowerCase())
      }
    const paid = tagged.filter((s) => {
      const campaign = (s.attributes.utm?.campaign ?? '').trim().toLowerCase()
      return campaign !== '' && !NOT_SET.has(campaign)
    })
    checks.push(
      check(
        'campaign_mismatch',
        paid
          .filter((s) => !known.has((s.attributes.utm?.campaign ?? '').trim().toLowerCase()))
          .map((s) => s.id),
        paid.length,
      ),
    )
  }

  // Two outcomes of one source in one identity cluster: the same deal entered twice.
  // Copies of a deal in two different systems are normal and not counted.
  const duplicateDeals: string[] = []
  for (const cluster of clusters) {
    const perConnection = new Map<string, string[]>()
    for (const member of cluster.members)
      if (isOutcomeBearing(member.canonicalType))
        perConnection.set(member.connectionId, [
          ...(perConnection.get(member.connectionId) ?? []),
          member.id,
        ])
    for (const ids of perConnection.values())
      if (ids.length > 1) duplicateDeals.push(...ids.slice(1))
  }
  checks.push(
    clusters.length === 0
      ? skipped('duplicate_deals', 'no_outcomes')
      : check('duplicate_deals', duplicateDeals, clusters.length, true),
  )

  // Contacts of one source that share a phone or e-mail hash.
  const contacts = records.filter((r) => r.canonicalType === 'customer')
  const seen = new Map<string, string>()
  const duplicateContacts = new Set<string>()
  for (const contact of [...contacts].sort((a, b) => a.id.localeCompare(b.id)))
    for (const xref of contact.crossReferences)
      if (xref.field === 'phone_hash' || xref.field === 'email_hash') {
        const key = `${contact.connectionId}|${xref.field}|${xref.value}`
        const first = seen.get(key)
        if (first && first !== contact.id) duplicateContacts.add(contact.id)
        else seen.set(key, contact.id)
      }
  checks.push(check('duplicate_contacts', [...duplicateContacts], contacts.length, true))

  const byConnection = live
    .map((connection) => {
      const own = clusters.filter((cluster) =>
        cluster.members.some(
          (m) => m.connectionId === connection.id && isOutcomeBearing(m.canonicalType),
        ),
      )
      return {
        connectionId: connection.id,
        displayName: connection.displayName,
        outcomes: own.length,
        withoutSource: own.filter((cluster) => unattributed(cluster.id)).length,
      }
    })
    .filter((row) => row.outcomes > 0)
    .sort((a, b) => b.outcomes - a.outcomes || a.displayName.localeCompare(b.displayName))

  const status = checks.reduce<ChainCheckStatus>(
    (worst, item) => (RANK[item.status] > RANK[worst] ? item.status : worst),
    'not_checked',
  )
  return {
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    outcomes: clusters.length,
    checks,
    status,
    byConnection,
  }
}

export async function chainAuditWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date; days: number },
): Promise<ChainAudit> {
  const [connections, records, linkRules, decisions] = await Promise.all([
    repo.listConnections(),
    repo.listRecords(),
    repo.listLinkRules(),
    repo.listPaymentDecisions(),
  ])
  const live = new Set(
    connections.filter((c) => c.health.status !== 'disconnected').map((c) => c.id),
  )
  const graph = buildIdentityGraph(
    records.filter((record) => live.has(record.connectionId)),
    linkRules,
    options.now.toISOString(),
    decisions,
  )
  return chainAudit({
    graph,
    attribution: attribute(graph),
    connections,
    now: options.now,
    days: options.days,
  })
}
