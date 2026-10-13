import type { AiUsageBudgetSnapshot, Period } from '@aera/domain'
import type { EvidenceItemDto } from './signals'

export const ASK_SUFFICIENCY = ['sufficient', 'partial', 'insufficient'] as const
export type AskSufficiencyDto = (typeof ASK_SUFFICIENCY)[number]

export const ASK_WARNING_CODES = [
  'INSUFFICIENT_EVIDENCE',
  'DEGRADED_DATA',
  'STALE_DATA',
  'CONFLICTING_EVIDENCE',
] as const
export type AskWarningCodeDto = (typeof ASK_WARNING_CODES)[number]

export const ASK_RECOMMENDED_VIEWS = [
  'dashboard',
  'funnel',
  'sources',
  'revenue',
  'marketing',
  'data-quality',
  'integrations',
  'investigations',
] as const
export type AskRecommendedViewDto = (typeof ASK_RECOMMENDED_VIEWS)[number]

export type AskAeraRequestDto = {
  question: string
  period: Period
  investigationId?: string
}

export type AskClaimDto = {
  id: string
  text: string
  evidenceIds: string[]
}

export type AskCitationDto = {
  evidenceId: string
  claimIds: string[]
}

export type AskUsageDto = AiUsageBudgetSnapshot & {
  replayed: boolean
}

export type AskAeraAnswerDto = {
  answer: string
  period: Period
  sufficiency: AskSufficiencyDto
  claims: AskClaimDto[]
  citations: AskCitationDto[]
  evidence: EvidenceItemDto[]
  warningCodes: AskWarningCodeDto[]
  recommendedViews: AskRecommendedViewDto[]
  usage: AskUsageDto
  generatedAt: string
}
