import type { MetricDto } from '@aera/contracts'
import type { Messages } from './i18n/ru'

export type Translate = (key: string, params?: Record<string, string | number>) => string

export function createTranslator(messages: Messages): Translate {
  return (key, params) => {
    const template = messages[key]
    if (template === undefined) return key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in params ? String(params[name]) : match,
    )
  }
}

/** Unknown is rendered as a dash, never as 0 (blueprint §69). */
export function formatMoneyMinor(
  amountMinor: number | null,
  currency: string,
  locale = 'ru-RU',
): string {
  if (amountMinor === null) return '—'
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(amountMinor / 100)
}

export function formatCount(value: number | null, locale = 'ru-RU'): string {
  if (value === null) return '—'
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
}

export function formatRatio(value: number | null, locale = 'ru-RU', digits = 1): string {
  if (value === null) return '—'
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: digits }).format(
    value,
  )
}

export function formatMetricValue(
  metric: Pick<MetricDto, 'unit' | 'value' | 'currency'>,
  fallbackCurrency: string,
  locale = 'ru-RU',
): string {
  switch (metric.unit) {
    case 'money':
      return formatMoneyMinor(metric.value, metric.currency ?? fallbackCurrency, locale)
    case 'ratio':
      return formatRatio(metric.value, locale)
    case 'count':
      return formatCount(metric.value, locale)
  }
}

export function formatChange(change: number | null, locale = 'ru-RU'): string | null {
  if (change === null) return null
  const sign = change > 0 ? '+' : change < 0 ? '−' : ''
  return `${sign}${formatRatio(Math.abs(change), locale)}`
}

export function formatAgo(iso: string | null, now: Date, t: Translate): string | null {
  if (!iso) return null
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000))
  if (minutes < 1) return t('time.justNow')
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.round(minutes / 60)
  if (hours < 48) return t('time.hours', { n: hours })
  return t('time.days', { n: Math.round(hours / 24) })
}

export function channelLabel(channel: string, t: Translate): string {
  if (channel === 'unattributed') return t('sources.unattributed')
  if (channel === 'direct') return t('sources.direct')
  return channel
}
