import { authVerificationMessages } from './auth-verification'
import { googleAnalyticsMessages } from './google-analytics'
import { ru as baseRu } from './ru'
import { workspaceAuthorityMessages } from './workspace-authority'

export const ru = {
  ...baseRu,
  ...authVerificationMessages,
  ...googleAnalyticsMessages,
  ...workspaceAuthorityMessages,
} as const
export type MessageKey = keyof typeof ru
export type Messages = Record<string, string>
