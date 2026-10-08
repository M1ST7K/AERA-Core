import { authVerificationMessages } from './auth-verification'
import { ru as baseRu } from './ru'

export const ru = { ...baseRu, ...authVerificationMessages } as const
export type MessageKey = keyof typeof ru
export type Messages = Record<string, string>
