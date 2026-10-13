import { authVerificationMessages } from './auth-verification'
import { commercialProjectionMessages } from './commercial-projection'
import { ru as baseRu } from './ru'
import { workspaceAuthorityMessages } from './workspace-authority'

export const ru = {
  ...baseRu,
  ...authVerificationMessages,
  ...workspaceAuthorityMessages,
  ...commercialProjectionMessages,
} as const
export type MessageKey = keyof typeof ru
export type Messages = Record<string, string>
