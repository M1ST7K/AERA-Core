import { isAttributed } from '@aera/attribution'
import { isInPeriod, type CanonicalRecord, type Period } from '@aera/domain'
import type { ResolvedPayment } from './resolve'

export const MARKETING_EVIDENCE_CALCULATION_VERSION = 1

export const CAMPAIGN_ATTRIBUTION_STATUSES = [
  'DETERMINISTIC',
  'UTM_MISSING',
  'UTM_AMBIGUOUS',
  'UTM_CONFLICT',
] as const

export type CampaignAttributionStatus = (typeof CAMPAIGN_ATTRIBUTION_STATUSES)[number]

/**
 * Provider-neutral campaign evidence for ADR-018 marketing return.
 * `attributedRevenue === null` means attribution cannot be proved; `0` is a proved zero.
 */
export type MarketingCampaignRow = {
  connectionId: string
  campaignId: string
  name: string | null
  spend: number
  impressions: number | null
  clicks: number | null
  utmCampaign: string | null
  utmSource: string | null
  attributionStatus: CampaignAttributionStatus
  attributedRevenue: number | null
  romi: number | null
  calculationVersion: number
}

type CampaignAccumulator = {
  connectionId: string
  campaignId: string
  name: string | null
  spend: number
  impressions: number | null
  clicks: number | null
  utmCampaigns: Set<string>
  utmSources: Set<string>
}

const utmKey = (value: string | undefined) => value?.trim().toLowerCase() || null

const sole = (values: ReadonlySet<string>): string | null =>
  values.size === 1 ? ([...values][0] ?? null) : null

/**
 * Builds deterministic campaign evidence from normalized canonical records and already-resolved
 * verified payments. Storage order is never authority: records are ordered explicitly and UTM
 * declarations are reconciled as sets before any revenue is attributed.
 */
export function buildMarketingCampaignEvidence(input: {
  records: readonly CanonicalRecord[]
  payments: readonly ResolvedPayment[]
  period: Period
  baseCurrency: string
}): MarketingCampaignRow[] {
  const spendRecords = input.records
    .filter(
      (record) =>
        record.canonicalType === 'marketing_performance' &&
        !record.deleted &&
        isInPeriod(record.occurredAt, input.period) &&
        record.attributes.spend?.currency === input.baseCurrency,
    )
    .sort(
      (a, b) =>
        a.connectionId.localeCompare(b.connectionId) ||
        (a.attributes.campaignId ?? a.source.providerEntityId).localeCompare(
          b.attributes.campaignId ?? b.source.providerEntityId,
        ) ||
        a.occurredAt.localeCompare(b.occurredAt) ||
        a.id.localeCompare(b.id),
    )

  const rows = new Map<string, CampaignAccumulator>()
  for (const record of spendRecords) {
    const campaignId = record.attributes.campaignId ?? record.source.providerEntityId
    const key = `${record.connectionId}::${campaignId}`
    let row = rows.get(key)
    if (!row) {
      row = {
        connectionId: record.connectionId,
        campaignId,
        name: null,
        spend: 0,
        impressions: null,
        clicks: null,
        utmCampaigns: new Set<string>(),
        utmSources: new Set<string>(),
      }
      rows.set(key, row)
    }

    row.spend += record.attributes.spend?.amountMinor ?? 0
    if (record.attributes.impressions !== undefined)
      row.impressions = (row.impressions ?? 0) + record.attributes.impressions
    if (record.attributes.clicks !== undefined)
      row.clicks = (row.clicks ?? 0) + record.attributes.clicks
    if (record.attributes.campaignName?.trim()) row.name = record.attributes.campaignName.trim()

    const campaign = utmKey(record.attributes.utm?.campaign)
    const source = utmKey(record.attributes.utm?.source)
    if (campaign) row.utmCampaigns.add(campaign)
    if (source) row.utmSources.add(source)
  }

  const prepared = [...rows.values()].map((row) => {
    const conflict = row.utmCampaigns.size > 1 || row.utmSources.size > 1
    const utmCampaign = conflict ? null : sole(row.utmCampaigns)
    const utmSource = conflict ? null : sole(row.utmSources)
    const attributionStatus: CampaignAttributionStatus = conflict
      ? 'UTM_CONFLICT'
      : utmCampaign
        ? 'DETERMINISTIC'
        : 'UTM_MISSING'
    return { row, utmCampaign, utmSource, attributionStatus }
  })

  // Preserve ADR-018's conservative rule: one normalized utm_campaign may identify only one
  // campaign in the selected evidence set. Even different declared sources do not relax this.
  const claims = new Map<string, number>()
  for (const item of prepared)
    if (item.attributionStatus === 'DETERMINISTIC' && item.utmCampaign)
      claims.set(item.utmCampaign, (claims.get(item.utmCampaign) ?? 0) + 1)

  const recordsById = new Map(input.records.map((record) => [record.id, record]))
  const payments = input.payments.filter((payment) =>
    isInPeriod(payment.record.occurredAt, input.period),
  )

  return prepared
    .map(({ row, utmCampaign, utmSource, attributionStatus }) => {
      let status = attributionStatus
      if (
        status === 'DETERMINISTIC' &&
        utmCampaign &&
        (claims.get(utmCampaign) ?? 0) !== 1
      )
        status = 'UTM_AMBIGUOUS'

      let attributedRevenue: number | null = null
      let romi: number | null = null
      if (status === 'DETERMINISTIC' && utmCampaign) {
        let revenue = 0
        for (const payment of payments) {
          if (!isAttributed(payment.attribution) || !payment.attribution?.sessionId) continue
          const session = recordsById.get(payment.attribution.sessionId)
          if (!session || session.canonicalType !== 'web_session' || session.deleted) continue
          const utm = session.attributes.utm ?? {}
          if (utmKey(utm.campaign) !== utmCampaign) continue
          if (utmSource && utmKey(utm.source) !== utmSource) continue
          revenue += payment.amountBase ?? 0
        }
        attributedRevenue = revenue
        romi = row.spend > 0 ? (revenue - row.spend) / row.spend : null
      }

      return {
        connectionId: row.connectionId,
        campaignId: row.campaignId,
        name: row.name,
        spend: row.spend,
        impressions: row.impressions,
        clicks: row.clicks,
        utmCampaign,
        utmSource,
        attributionStatus: status,
        attributedRevenue,
        romi,
        calculationVersion: MARKETING_EVIDENCE_CALCULATION_VERSION,
      }
    })
    .sort(
      (a, b) =>
        b.spend - a.spend ||
        a.connectionId.localeCompare(b.connectionId) ||
        a.campaignId.localeCompare(b.campaignId),
    )
}
