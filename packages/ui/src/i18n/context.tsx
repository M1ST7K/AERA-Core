import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { createTranslator, type Translate } from '../format'
import { authVerificationMessages } from './auth-verification'
import { ru, type Messages } from './ru'

type I18n = { t: Translate; locale: string }

const defaultMessages: Messages = { ...ru, ...authVerificationMessages }
const I18nContext = createContext<I18n>({
  t: createTranslator(defaultMessages),
  locale: 'ru-RU',
})

export function I18nProvider({
  messages = defaultMessages,
  locale = 'ru-RU',
  children,
}: {
  messages?: Messages
  locale?: string
  children: ReactNode
}) {
  const value = useMemo(() => ({ t: createTranslator(messages), locale }), [messages, locale])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18n {
  return useContext(I18nContext)
}
