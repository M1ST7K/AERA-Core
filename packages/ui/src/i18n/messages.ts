import { authVerificationMessages } from './auth-verification'
import { googleAnalyticsMessagesRu } from './google-analytics'
import { ru as baseRu } from './ru'
import { workspaceAuthorityMessages } from './workspace-authority'

export const ru = {
  ...baseRu,
  ...authVerificationMessages,
  ...googleAnalyticsMessagesRu,
  ...workspaceAuthorityMessages,
} as const
export type MessageKey = keyof typeof ru
export type Messages = Record<string, string>
