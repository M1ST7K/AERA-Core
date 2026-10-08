import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { createTranslator, type Translate } from '../format'
import { ru, type Messages } from './messages'

type I18n = { t: Translate; locale: string }

const I18nContext = createContext<I18n>({ t: createTranslator(ru), locale: 'ru-RU' })

export function I18nProvider({
  messages = ru,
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
