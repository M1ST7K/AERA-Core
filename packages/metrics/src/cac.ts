import { channelOfSession, isAttributed } from '@aera/attribution'
import {
  isConnectionDegrading,
  isInPeriod,
  type CanonicalRecord,
  type Connection,
  type Period,
} from '@aera/domain'
import type { IdentityGraph } from '@aera/identity'
import type { Resolution, ResolvedPayment } from './resolve'

/**
 * CAC = ad spend of the slice in the period (base currency, minor units) ÷ customers acquired
 * through the slice in the period. A customer is acquired in the period when their first counted
 * verified payment over all synced history falls in it (the same rule as the `cac` metric); the
 * slice of the acquisition is the deterministic attribution of that first payment. Nothing else
 * stands in for the acquired count: no leads, no clicks, no platform conversions.
 */
export const CAC_FORMULA_VERSION = 1

export type CacDimension = 'account' | 'channel' | 'campaign'

export type CacUnavailableReason =
  /** No ad cabinet with spend is connected. */
  | 'SPEND_SOURCE_NOT_CONNECTED'
  /** No verified paid revenue source: acquisitions cannot be counted. */
  | 'PAYMENTS_NOT_CONNECTED'
  /** No connected ad account declares this channel (utm_source) for its spend. */
  | 'SPEND_NOT_MAPPED'
  /** The campaign (or a campaign of the account) has no unique utm_campaign link. */
  | 'ACQUISITION_NOT_LINKED'
  /** Spend is known, but nobody was acquired through the slice: no division by zero. */
  | 'NO_ACQUISITIONS'

export type CacRow = {
  dimension: CacDimension
  /**
   * Stable identity. Account: `connectionId::externalAccountId` (empty when the report carries no
   * account ID); channel: the attribution channel key; campaign: `connectionId::campaignId`.
   * Display names are labels only and never identify a row.
   */
  key: string
  connectionId: string | null
  externalAccountId: string | null
  channelKey: string | null
  campaignId: string | null
  label: string | null
  /** Base-currency minor units; null when the slice's spend is unknown. */
  spend: number | null
  acquired: number | null
  /** Base-currency minor units per acquired customer, rounded; null when not computable. */
  cac: number | null
  availability: 'available' | 'degraded' | 'unavailable'
  unavailableReason: CacUnavailableReason | null
}

export type CacBreakdown = {
  formulaVersion: number
  period: Period
  /** Spend rows in another currency were excluded: every row is degraded. */
  spendCurrencyMismatch: boolean
  rows: CacRow[]
}

type Acquisition = { customerId: string; payment: ResolvedPayment }

const utmKey = (value: string | undefined) => value?.trim().toLowerCase() || null

/** Channel key of a spend row, in the same form as {@link channelOfSession}; null if undeclared. */
export function spendChannelKey(record: CanonicalRecord): string | null {
  return record.attributes.utm?.source ? channelOfSession(record).key : null
}

/** Customers whose first counted verified payment over all history falls in the period. */
export function acquisitionsIn(resolution: Resolution, period: Period): Acquisition[] {
  const customersOf = new Map(resolution.outcomes.map((o) => [o.cluster.id, o.cluster.customerIds]))
  const first = new Map<string, ResolvedPayment>()
  for (const p of resolution.payments) {
    const ref = p.record.relations.customer
    const ids = p.clusterId
      ? (customersOf.get(p.clusterId) ?? [])
      : ref
        ? [`${p.record.connectionId}::${ref.providerEntityType}::${ref.providerEntityId}`]
        : []
    for (const id of ids) {
      const known = first.get(id)
      if (
        !known ||
        p.record.occurredAt < known.record.occurredAt ||
        (p.record.occurredAt === known.record.occurredAt && p.record.id < known.record.id)
      )
        first.set(id, p)
    }
  }
  return [...first.entries()]
    .filter(([, p]) => isInPeriod(p.record.occurredAt, period))
    .map(([customerId, payment]) => ({ customerId, payment }))
}

export function buildCacBreakdown(input: {
  period: Period
  connections: Connection[]
  graph: IdentityGraph
  resolution: Resolution
  spend: { records: CanonicalRecord[]; mismatched: boolean }
  paidSourceConnected: boolean
  spendSourceConnected: boolean
}): CacBreakdown {
  const { period, spend } = input
  const base = { formulaVersion: CAC_FORMULA_VERSION, period }
  if (!input.spendSourceConnected)
    return { ...base, spendCurrencyMismatch: spend.mismatched, rows: [] }
  const acquisitions = input.paidSourceConnected ? acquisitionsIn(input.resolution, period) : []
  const byId = new Map(input.connections.map((c) => [c.id, c]))
  const degradedConnection = (id: string | null) => {
    const c = id ? byId.get(id) : undefined
    return c ? isConnectionDegrading(c.health.status) : false
  }

  type Campaign = {
    connectionId: string
    campaignId: string
    accountId: string | null
    name: string | null
    channelKey: string | null
    spend: number
    utmCampaign: string | null
    utmSource: string | null
  }
  const campaigns = new Map<string, Campaign>()
  for (const r of spend.records) {
    const campaignId = r.attributes.campaignId ?? r.source.providerEntityId
    const key = `${r.connectionId}::${campaignId}`
    let row = campaigns.get(key)
    if (!row) {
      row = {
        connectionId: r.connectionId,
        campaignId,
        accountId: r.attributes.adAccountId ?? null,
        name: r.attributes.campaignName ?? null,
        channelKey: spendChannelKey(r),
        spend: 0,
        utmCampaign: utmKey(r.attributes.utm?.campaign),
        utmSource: utmKey(r.attributes.utm?.source),
      }
      campaigns.set(key, row)
    }
    row.spend += r.attributes.spend?.amountMinor ?? 0
    if (r.attributes.campaignName) row.name = r.attributes.campaignName
  }

  // A utm_campaign value claimed by two campaigns is ambiguous: neither is linked (ADR-009).
  const claims = new Map<string, number>()
  for (const c of campaigns.values())
    if (c.utmCampaign) claims.set(c.utmCampaign, (claims.get(c.utmCampaign) ?? 0) + 1)
  const linked = (c: Campaign) => c.utmCampaign !== null && claims.get(c.utmCampaign) === 1
  const acquiredBy = new Map<string, number>()
  for (const a of acquisitions) {
    const attribution = a.payment.attribution
    if (!isAttributed(attribution) || !attribution?.sessionId) continue
    const utm = input.graph.records.get(attribution.sessionId)?.attributes.utm ?? {}
    for (const [key, c] of campaigns) {
      if (!linked(c) || utmKey(utm.campaign) !== c.utmCampaign) continue
      if (c.utmSource && utmKey(utm.source) !== c.utmSource) continue
      acquiredBy.set(key, (acquiredBy.get(key) ?? 0) + 1)
      break
    }
  }

  const finish = (row: Omit<CacRow, 'cac' | 'availability' | 'unavailableReason'>): CacRow => {
    const reason: CacUnavailableReason | null = !input.paidSourceConnected
      ? 'PAYMENTS_NOT_CONNECTED'
      : row.spend === null
        ? 'SPEND_NOT_MAPPED'
        : row.acquired === null
          ? 'ACQUISITION_NOT_LINKED'
          : row.acquired === 0
            ? 'NO_ACQUISITIONS'
            : null
    const cac =
      reason === null && row.spend !== null && row.acquired
        ? Math.round(row.spend / row.acquired)
        : null
    const degraded = spend.mismatched || degradedConnection(row.connectionId)
    return {
      ...row,
      ...(reason === 'PAYMENTS_NOT_CONNECTED' ? { acquired: null } : {}),
      cac,
      availability: cac === null ? 'unavailable' : degraded ? 'degraded' : 'available',
      unavailableReason: reason,
    }
  }

  const rows: CacRow[] = []
  for (const [key, c] of campaigns)
    rows.push(
      finish({
        dimension: 'campaign',
        key,
        connectionId: c.connectionId,
        externalAccountId: c.accountId,
        channelKey: c.channelKey,
        campaignId: c.campaignId,
        label: c.name,
        spend: c.spend,
        acquired: linked(c) ? (acquiredBy.get(key) ?? 0) : null,
      }),
    )

  const accounts = new Map<string, Campaign[]>()
  for (const c of campaigns.values()) {
    const key = `${c.connectionId}::${c.accountId ?? ''}`
    accounts.set(key, [...(accounts.get(key) ?? []), c])
  }
  for (const [key, list] of accounts) {
    const first = list[0]!
    const channels = new Set(list.map((c) => c.channelKey))
    // Every campaign that spent must be linked, or acquisitions through it would be missed.
    const complete = list.every((c) => c.spend === 0 || linked(c))
    rows.push(
      finish({
        dimension: 'account',
        key,
        connectionId: first.connectionId,
        externalAccountId: first.accountId,
        channelKey: channels.size === 1 ? first.channelKey : null,
        campaignId: null,
        label: byId.get(first.connectionId)?.displayName ?? null,
        spend: list.reduce((sum, c) => sum + c.spend, 0),
        acquired: complete
          ? list.reduce(
              (sum, c) => sum + (acquiredBy.get(`${c.connectionId}::${c.campaignId}`) ?? 0),
              0,
            )
          : null,
      }),
    )
  }

  const channelSpend = new Map<string, number>()
  for (const c of campaigns.values())
    if (c.channelKey)
      channelSpend.set(c.channelKey, (channelSpend.get(c.channelKey) ?? 0) + c.spend)
  const channelAcquired = new Map<string, number>()
  for (const a of acquisitions) {
    if (!isAttributed(a.payment.attribution)) continue
    const key = a.payment.attribution!.channel.key
    channelAcquired.set(key, (channelAcquired.get(key) ?? 0) + 1)
  }
  for (const key of new Set([...channelSpend.keys(), ...channelAcquired.keys()]))
    rows.push(
      finish({
        dimension: 'channel',
        key,
        connectionId: null,
        externalAccountId: null,
        channelKey: key,
        campaignId: null,
        label: key,
        spend: channelSpend.get(key) ?? null,
        acquired: channelAcquired.get(key) ?? 0,
      }),
    )

  const order: Record<CacDimension, number> = { account: 0, channel: 1, campaign: 2 }
  rows.sort(
    (a, b) =>
      order[a.dimension] - order[b.dimension] ||
      (b.spend ?? -1) - (a.spend ?? -1) ||
      a.key.localeCompare(b.key),
  )
  return { ...base, spendCurrencyMismatch: spend.mismatched, rows }
}
