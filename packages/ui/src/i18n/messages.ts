import { authVerificationMessages } from './auth-verification'
import { cacPlanMessagesRu } from './cac-plan'
import { googleAnalyticsMessagesRu } from './google-analytics'
import { ru as baseRu } from './ru'
import { workspaceAuthorityMessages } from './workspace-authority'

export const ru = {
  ...baseRu,
  ...authVerificationMessages,
  ...cacPlanMessagesRu,
  ...googleAnalyticsMessagesRu,
  ...workspaceAuthorityMessages,
} as const
export type MessageKey = keyof typeof ru
export type Messages = Record<string, string>
