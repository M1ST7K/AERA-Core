import { authVerificationMessages } from './auth-verification'
import { desktopBillingMessages } from './desktop-billing'
import { ru as baseRu } from './ru'
import { workspaceAuthorityMessages } from './workspace-authority'

export const ru = {
  ...baseRu,
  ...authVerificationMessages,
  ...workspaceAuthorityMessages,
  ...desktopBillingMessages,
} as const
export type MessageKey = keyof typeof ru
export type Messages = Record<string, string>
