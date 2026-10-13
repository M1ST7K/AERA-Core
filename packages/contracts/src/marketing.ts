import type { Period } from '@aera/domain'
import type { MetricDto } from './index'

export const MARKETING_CAMPAIGN_ATTRIBUTION_STATUSES = [
  'DETERMINISTIC',
  'UTM_MISSING',
  'UTM_AMBIGUOUS',
  'UTM_CONFLICT',
] as const

export type MarketingCampaignAttributionStatus =
  (typeof MARKETING_CAMPAIGN_ATTRIBUTION_STATUSES)[number]

export type MarketingCampaignDto = {
  connectionId: string
  campaignId: string
  name: string | null
  /** Workspace base-currency minor units. */
  spend: number
  impressions: number | null
  clicks: number | null
  /** Normalized declared values used only for deterministic attribution. */
  utmCampaign: string | null
  utmSource: string | null
  attributionStatus: MarketingCampaignAttributionStatus
  /** null = campaign revenue attribution cannot be proved; 0 = proved no verified revenue. */
  attributedRevenue: number | null
  romi: number | null
  calculationVersion: number
}

/** Provider-neutral marketing projection; no raw provider payloads or customer identifiers. */
export type MarketingDto = {
  period: Period
  comparison: Period
  currency: string
  generatedAt: string
  metrics: MetricDto[]
  campaigns: MarketingCampaignDto[]
}
