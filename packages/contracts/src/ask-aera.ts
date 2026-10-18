import type { AiRequestUsage } from '@aera/domain'

export type AskAeraLocale = 'ru' | 'en'

export type AskAeraSourceDto = {
  id: string
  displayName: string
  status: string
}

export type AskAeraResponseDto = {
  workspaceId: string
  recognized: boolean
  kind: 'help' | 'sources' | 'changes' | 'metric'
  answer: string
  periodDays: number | null
  sources: AskAeraSourceDto[]
  /** Current metering state after a consumed business question; null when no quota was spent. */
  aiRequests: AiRequestUsage | null
}
