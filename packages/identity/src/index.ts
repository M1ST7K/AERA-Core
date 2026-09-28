import {
  isOutcomeBearing,
  type BusinessGraphEdge,
  type CanonicalRecord,
  type CrossConnectionLinkRule,
  type IdentityLink,
  type IdentityMethod,
  type ProviderRef,
} from '@aera/domain'

/** One real-world business outcome, possibly represented in several connections. */
export type OutcomeCluster = {
  id: string
  members: CanonicalRecord[]
  leadIds: string[]
  customerIds: string[]
  paymentIds: string[]
  /** Deterministic links from this outcome (or its leads) to web sessions. */
  sessionLinks: Array<{ sessionId: string; method: IdentityMethod; via: string }>
  /** Identifiers that matched more than one session — never used for attribution. */
  ambiguous: boolean
  occurredAt: string
}

export type IdentityGraph = {
  records: Map<string, CanonicalRecord>
  clusters: OutcomeCluster[]
  clusterOfRecord: Map<string, string>
  /** Leads that are not part of any outcome cluster, with their own session links. */
  leadSessionLinks: Map<string, Array<{ sessionId: string; method: IdentityMethod }>>
  unmatchedPaymentIds: string[]
  links: IdentityLink[]
}

const ATTRIBUTION_METHODS: ReadonlySet<IdentityMethod> = new Set([
  'aera_lead_id',
  'verified_form_mapping',
  'purchase_id',
  'analytics_client_id',
  'click_id',
])

class UnionFind {
  private readonly parent = new Map<string, string>()
  find(x: string): string {
    let root = x
    while (this.parent.get(root) !== undefined && this.parent.get(root) !== root)
      root = this.parent.get(root)!
    this.parent.set(x, root)
    return root
  }
  union(a: string, b: string) {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) this.parent.set(rb < ra ? ra : rb, rb < ra ? rb : ra)
  }
}

const refKey = (connectionId: string, ref: ProviderRef) =>
  `${connectionId}::${ref.providerEntityType}::${ref.providerEntityId}`

/**
 * Builds the identity graph deterministically from stored records. Rebuilt from scratch, so
 * late-arriving records (e.g. a payment before its order) attach correctly.
 * Never merges by display name or other probabilistic signals (blueprint §28, §104).
 */
export function buildIdentityGraph(
  allRecords: readonly CanonicalRecord[],
  linkRules: readonly CrossConnectionLinkRule[],
  createdAt: string,
): IdentityGraph {
  const records = new Map(allRecords.map((r) => [r.id, r]))
  const byRef = new Map(allRecords.map((r) => [refKey(r.connectionId, r.source), r]))
  const links: IdentityLink[] = []
  const link = (
    left: CanonicalRecord,
    right: CanonicalRecord,
    method: IdentityMethod,
    sourceConnectionId: string | null,
  ) =>
    links.push({
      workspaceId: left.workspaceId,
      leftId: left.id,
      rightId: right.id,
      method,
      confidence: 1,
      sourceConnectionId,
      createdAt,
    })

  const live = allRecords.filter((r) => !r.deleted)
  const uf = new UnionFind()
  const outcomes = live.filter((r) => isOutcomeBearing(r.canonicalType))
  for (const o of outcomes) uf.find(o.id)

  // Cross-connection sameness: explicit external references configured per workspace.
  for (const record of outcomes) {
    for (const xref of record.crossReferences) {
      for (const rule of linkRules) {
        if (rule.fromConnectionId !== record.connectionId || rule.field !== xref.field) continue
        const target = byRef.get(
          refKey(rule.toConnectionId, {
            providerEntityType: rule.toProviderEntityType,
            providerEntityId: xref.value,
          }),
        )
        if (target && !target.deleted && isOutcomeBearing(target.canonicalType)) {
          uf.union(record.id, target.id)
          link(record, target, rule.method, record.connectionId)
        }
      }
    }
  }

  // Global identifiers index for sessions.
  const sessionsByIdentifier = new Map<string, CanonicalRecord[]>()
  for (const s of live.filter((r) => r.canonicalType === 'web_session')) {
    for (const id of s.identifiers) {
      if (!ATTRIBUTION_METHODS.has(id.method)) continue
      const key = `${id.method}:${id.value}`
      sessionsByIdentifier.set(key, [...(sessionsByIdentifier.get(key) ?? []), s])
    }
  }
  const sessionMatches = (record: CanonicalRecord) => {
    const matches: Array<{ session: CanonicalRecord; method: IdentityMethod }> = []
    let ambiguous = false
    for (const id of record.identifiers) {
      if (!ATTRIBUTION_METHODS.has(id.method)) continue
      const sessions = sessionsByIdentifier.get(`${id.method}:${id.value}`) ?? []
      if (sessions.length > 1) ambiguous = true
      else if (sessions[0]) matches.push({ session: sessions[0], method: id.method })
    }
    return { matches, ambiguous }
  }

  const resolveRelation = (record: CanonicalRecord, role: keyof CanonicalRecord['relations']) => {
    const ref = record.relations[role]
    const target = ref ? byRef.get(refKey(record.connectionId, ref)) : undefined
    return target && !target.deleted ? target : undefined
  }

  const grouped = new Map<string, CanonicalRecord[]>()
  for (const o of outcomes) {
    const root = uf.find(o.id)
    grouped.set(root, [...(grouped.get(root) ?? []), o])
  }

  const clusterOfRecord = new Map<string, string>()
  const clusters: OutcomeCluster[] = []
  for (const [root, members] of grouped) {
    const clusterId = `oc_${root}`
    const leadIds = new Set<string>()
    const customerIds = new Set<string>()
    const sessionLinks: OutcomeCluster['sessionLinks'] = []
    let ambiguous = false

    for (const member of members) {
      clusterOfRecord.set(member.id, clusterId)
      const lead = resolveRelation(member, 'lead')
      const customer = resolveRelation(member, 'customer')
      if (customer) {
        customerIds.add(customer.id)
        link(member, customer, 'provider_relationship', member.connectionId)
      }
      for (const candidate of lead ? [member, lead] : [member]) {
        if (candidate !== member) {
          leadIds.add(candidate.id)
          link(member, candidate, 'provider_relationship', member.connectionId)
        }
        const found = sessionMatches(candidate)
        ambiguous ||= found.ambiguous
        for (const m of found.matches) {
          sessionLinks.push({ sessionId: m.session.id, method: m.method, via: candidate.id })
          link(candidate, m.session, m.method, null)
        }
      }
    }
    clusters.push({
      id: clusterId,
      members,
      leadIds: [...leadIds],
      customerIds: [...customerIds],
      paymentIds: [],
      sessionLinks: dedupeSessionLinks(sessionLinks),
      ambiguous,
      occurredAt: members.reduce(
        (min, m) => (m.occurredAt < min ? m.occurredAt : min),
        members[0]!.occurredAt,
      ),
    })
  }

  /**
   * A payment recorded in one connection may reference an outcome held by another (e.g. a
   * payment system quoting the order number). Only explicit link rules resolve it, and only
   * when every reference points at the same outcome; otherwise the payment stays unmatched.
   */
  const crossConnectionOutcome = (payment: CanonicalRecord) => {
    const targets = new Map<string, { record: CanonicalRecord; method: IdentityMethod }>()
    for (const xref of payment.crossReferences) {
      for (const rule of linkRules) {
        if (rule.fromConnectionId !== payment.connectionId || rule.field !== xref.field) continue
        const target = byRef.get(
          refKey(rule.toConnectionId, {
            providerEntityType: rule.toProviderEntityType,
            providerEntityId: xref.value,
          }),
        )
        if (target && !target.deleted && isOutcomeBearing(target.canonicalType))
          targets.set(target.id, { record: target, method: rule.method })
      }
    }
    const clustersHit = new Set([...targets.keys()].map((id) => clusterOfRecord.get(id)))
    return clustersHit.size === 1 ? [...targets.values()][0] : undefined
  }

  const clusterById = new Map(clusters.map((c) => [c.id, c]))
  const unmatchedPaymentIds: string[] = []
  for (const payment of allRecords.filter((r) => r.canonicalType === 'payment')) {
    const sameConnection = resolveRelation(payment, 'outcome')
    const crossConnection = sameConnection ? undefined : crossConnectionOutcome(payment)
    const outcome = sameConnection ?? crossConnection?.record
    const clusterId = outcome ? clusterOfRecord.get(outcome.id) : undefined
    if (clusterId) {
      clusterById.get(clusterId)!.paymentIds.push(payment.id)
      clusterOfRecord.set(payment.id, clusterId)
      link(
        payment,
        outcome!,
        crossConnection?.method ?? 'provider_relationship',
        payment.connectionId,
      )
    } else if (!payment.deleted) {
      unmatchedPaymentIds.push(payment.id)
    }
  }

  const leadSessionLinks = new Map<string, Array<{ sessionId: string; method: IdentityMethod }>>()
  for (const lead of live.filter((r) => r.canonicalType === 'lead')) {
    const found = sessionMatches(lead)
    if (!found.ambiguous && found.matches.length) {
      leadSessionLinks.set(
        lead.id,
        found.matches.map((m) => ({ sessionId: m.session.id, method: m.method })),
      )
    }
  }

  return { records, clusters, clusterOfRecord, leadSessionLinks, unmatchedPaymentIds, links }
}

function dedupeSessionLinks(links: OutcomeCluster['sessionLinks']) {
  const seen = new Map<string, OutcomeCluster['sessionLinks'][number]>()
  for (const l of links)
    if (!seen.has(`${l.sessionId}:${l.method}`)) seen.set(`${l.sessionId}:${l.method}`, l)
  return [...seen.values()]
}

/** Converts deterministic identity links into directional business-graph edges. */
export function businessGraphEdges(
  graph: IdentityGraph,
  calculatedAt: string,
): BusinessGraphEdge[] {
  const edges = new Map<string, BusinessGraphEdge>()
  const add = (
    from: CanonicalRecord,
    to: CanonicalRecord,
    relationType: BusinessGraphEdge['relationType'],
    link: IdentityLink,
  ) => {
    const edge: BusinessGraphEdge = {
      workspaceId: from.workspaceId,
      fromRecordId: from.id,
      toRecordId: to.id,
      relationType,
      sourceConnectionId: link.sourceConnectionId,
      attributionMethod: link.method,
      confidence: 1,
      validFrom: from.occurredAt > to.occurredAt ? from.occurredAt : to.occurredAt,
      validTo: null,
      calculatedAt,
    }
    const key = `${edge.fromRecordId}|${edge.relationType}|${edge.toRecordId}|${edge.attributionMethod}`
    if (!edges.has(key)) edges.set(key, edge)
  }

  for (const link of graph.links) {
    const left = graph.records.get(link.leftId)
    const right = graph.records.get(link.rightId)
    if (!left || !right || left.deleted || right.deleted) continue

    if (left.canonicalType === 'payment' && isOutcomeBearing(right.canonicalType)) {
      add(right, left, 'outcome_settled_by_payment', link)
      continue
    }
    if (isOutcomeBearing(left.canonicalType) && right.canonicalType === 'customer') {
      add(right, left, 'customer_owns_outcome', link)
      continue
    }
    if (isOutcomeBearing(left.canonicalType) && right.canonicalType === 'lead') {
      add(right, left, 'lead_progressed_to_outcome', link)
      continue
    }
    if (left.canonicalType === 'lead' && right.canonicalType === 'web_session') {
      add(right, left, 'session_generated_lead', link)
      continue
    }
    if (isOutcomeBearing(left.canonicalType) && right.canonicalType === 'web_session') {
      add(right, left, 'session_influenced_outcome', link)
      continue
    }
    if (isOutcomeBearing(left.canonicalType) && isOutcomeBearing(right.canonicalType)) {
      const [from, to] = left.id < right.id ? [left, right] : [right, left]
      add(from, to, 'same_business_outcome', link)
    }
  }

  return [...edges.values()].sort((a, b) =>
    `${a.fromRecordId}|${a.relationType}|${a.toRecordId}`.localeCompare(
      `${b.fromRecordId}|${b.relationType}|${b.toRecordId}`,
    ),
  )
}
