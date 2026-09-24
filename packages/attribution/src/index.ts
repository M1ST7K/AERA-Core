import {
  attributionClassForMethod,
  type AttributionClass,
  type CanonicalRecord,
  type IdentityMethod,
} from '@aera/domain'
import type { IdentityGraph } from '@aera/identity'

export const UNATTRIBUTED_CHANNEL = 'unattributed'
export const DIRECT_CHANNEL = 'direct'

export type Channel = { key: string; source: string; medium: string | null }

export function channelOfSession(session: CanonicalRecord): Channel {
  const utm = session.attributes.utm ?? {}
  if (utm.source) {
    const medium = utm.medium ?? null
    return { key: medium ? `${utm.source} / ${medium}` : utm.source, source: utm.source, medium }
  }
  const referrer = session.attributes.referrer
  if (referrer) {
    try {
      const host = new URL(referrer).hostname
      return { key: `${host} / referral`, source: host, medium: 'referral' }
    } catch {
      // Malformed referrer: treated as direct rather than guessed.
    }
  }
  return { key: DIRECT_CHANNEL, source: DIRECT_CHANNEL, medium: null }
}

export type Attribution = {
  subjectId: string
  attributionClass: AttributionClass
  channel: Channel
  sessionId: string | null
  method: IdentityMethod | null
  evidence: string[]
}

const unattributed = (subjectId: string, reason: string): Attribution => ({
  subjectId,
  attributionClass: 'UNATTRIBUTED',
  channel: { key: UNATTRIBUTED_CHANNEL, source: UNATTRIBUTED_CHANNEL, medium: null },
  sessionId: null,
  method: null,
  evidence: [reason],
})

/**
 * Deterministic first-touch attribution over verified identity links (blueprint §30).
 * Ambiguous identifiers produce UNATTRIBUTED — never a "looks likely" guess.
 */
function attributeFromLinks(
  graph: IdentityGraph,
  subjectId: string,
  links: ReadonlyArray<{ sessionId: string; method: IdentityMethod }>,
  ambiguous: boolean,
): Attribution {
  if (ambiguous) return unattributed(subjectId, 'ambiguous_identifier')
  const candidates = links
    .map((l) => ({ ...l, session: graph.records.get(l.sessionId) }))
    .filter((l): l is typeof l & { session: CanonicalRecord } => l.session !== undefined)
    .sort(
      (a, b) =>
        a.session.occurredAt.localeCompare(b.session.occurredAt) ||
        a.session.id.localeCompare(b.session.id),
    )
  const first = candidates[0]
  if (!first) return unattributed(subjectId, 'no_deterministic_link')
  return {
    subjectId,
    attributionClass: attributionClassForMethod(first.method),
    channel: channelOfSession(first.session),
    sessionId: first.session.id,
    method: first.method,
    evidence: candidates.map((c) => `${c.method}:${c.session.id}`),
  }
}

export type AttributionIndex = {
  byCluster: Map<string, Attribution>
  byLead: Map<string, Attribution>
}

export function attribute(graph: IdentityGraph): AttributionIndex {
  const byCluster = new Map<string, Attribution>()
  for (const cluster of graph.clusters) {
    byCluster.set(
      cluster.id,
      attributeFromLinks(graph, cluster.id, cluster.sessionLinks, cluster.ambiguous),
    )
  }
  const byLead = new Map<string, Attribution>()
  for (const record of graph.records.values()) {
    if (record.canonicalType !== 'lead' || record.deleted) continue
    byLead.set(
      record.id,
      attributeFromLinks(graph, record.id, graph.leadSessionLinks.get(record.id) ?? [], false),
    )
  }
  return { byCluster, byLead }
}

export function isAttributed(a: Attribution | undefined): boolean {
  return a !== undefined && a.attributionClass !== 'UNATTRIBUTED'
}
