import type { AiRequestUsage } from '@aera/domain'

export type AskAeraLocale = 'ru' | 'en'

export type AskAeraSourceDto = {
  id: string
  displayName: string
  status: string
}

/** Client-bound keys only. Money in `current`/`comparison` always comes from Core, never the LLM. */
export type AskAeraBoundEvidenceDto = {
  metricKey: string
  current: number | null
  comparison: number | null
  unit: string
}

export type AskAeraBoundContextDto = {
  briefId: string | null
  insightId: string | null
  metricKeys: string[]
  evidence: AskAeraBoundEvidenceDto[]
}

export type AskAeraRequestDto = {
  message: string
  locale?: AskAeraLocale
  briefId?: string
  insightId?: string
  metricKeys?: string[]
  /** Bind keys only. Client-supplied amounts are ignored. */
  evidence?: Array<string | { metricKey: string }>
}

export type AskAeraResponseDto = {
  workspaceId: string
  recognized: boolean
  kind: 'help' | 'sources' | 'changes' | 'metric' | 'insight' | 'brief' | 'open'
  answer: string
  periodDays: number | null
  sources: AskAeraSourceDto[]
  /** Current metering state after a consumed business question; null when no quota was spent. */
  aiRequests: AiRequestUsage | null
  context: AskAeraBoundContextDto
}

export type AskAeraHistoryMessageDto = {
  id: string
  role: 'user' | 'assistant'
  text: string
  kind: string | null
  createdAt: string
  /** True for turns of the caller's current login session; only these reach the model. */
  currentSession: boolean
}

export type AskAeraHistoryDto = {
  workspaceId: string
  messages: AskAeraHistoryMessageDto[]
}
