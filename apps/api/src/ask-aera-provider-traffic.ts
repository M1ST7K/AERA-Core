import { siteTrafficForPeriod } from '@aera/metrics'
import type { CanonicalRecord, Connection, Period } from '@aera/domain'

/** Explicit source-bound questions need evidence from that source, not a GA4 fallback. */
export function asksForMetricaData(message: string): boolean {
  if (!message.trim() || message.length > 500) return false
  if (!/(?:яндекс\s*метрик|метрик[аиеуы]|yandex[\s._-]*metrica|metrica)/iu.test(message))
    return false
  // Never answer a sales/revenue/order question with traffic counters.
  if (/(?:продаж|выручк|доход|товар|заказ|покупк|оплат|profit|revenu|sales|orders?|purchases?)/iu.test(message))
    return false
  // A multi-provider investigation should use the general source router.
  return !/(?:мой\s*склад|moysklad|airtable|ga4|google\s*analytics)/iu.test(message)
}

export function metricaStoredTraffic(input: {
  workspaceId: string
  connections: readonly Connection[]
  records: readonly CanonicalRecord[]
  period: Period
  days: number
  locale: 'ru' | 'en'
}): { answer: string; connection: Connection | null } {
  const metrica = input.connections.filter((source) =>
    source.workspaceId === input.workspaceId &&
    source.providerKey === 'rest-api' &&
    source.config?.['template'] === 'yandex_metrica' &&
    source.health.status !== 'disconnected',
  )
  const scopedRecords = input.records.filter((record) => record.workspaceId === input.workspaceId)
  const traffic = siteTrafficForPeriod(metrica, scopedRecords, input.period)
  const ru = input.locale === 'ru'
  if (!traffic.connection)
    return {
      answer: ru
        ? 'В этом рабочем пространстве нет активного источника Яндекс Метрики. Проверьте выбранную компанию и подключение счётчика.'
        : 'There is no active Yandex Metrica source in this workspace. Check the selected workspace and counter.',
      connection: null,
    }
  if (traffic.visits === null)
    return {
      answer: ru
        ? `Яндекс Метрика подключена, но в AERA нет отчётных строк с визитами за последние ${input.days} дней. Это не ноль посещений: проверьте последнюю синхронизацию, ошибки чтения и разрешения счётчика в разделе «Источники».`
        : `Yandex Metrica is connected, but AERA has no stored visit-report rows for the last ${input.days} days. This is not a measured zero. Check synchronization, read errors and counter access in Sources.`,
      connection: traffic.connection,
    }
  const allViewsPresent = traffic.records.every((item) =>
    typeof item.attributes.views === 'number' &&
    Number.isSafeInteger(item.attributes.views) && item.attributes.views >= 0,
  )
  const views = allViewsPresent
    ? traffic.records.reduce((sum, item) => sum + item.attributes.views!, 0)
    : null
  return {
    answer: ru
      ? `Яндекс Метрика «${traffic.connection.displayName}»: за последние ${input.days} дней AERA сохранила ${traffic.visits} визитов${views === null ? '; число просмотров страниц пока не подтверждено по всем строкам' : ` и ${views} просмотров страниц`}. Источник — сохранённые отчёты именно этого счётчика; GA4 не подмешивается. Уникальных посетителей, отказы, каналы и полноту данных нельзя доказать по этим агрегатам. Для более детальной статистики необходимы отдельные поля/отчёты Метрики.`
      : `Yandex Metrica "${traffic.connection.displayName}": AERA stored ${traffic.visits} visits${views === null ? ' (page views not verified across all rows)' : ` and ${views} page views`} over the last ${input.days} days. Only this counter's stored reports are counted; GA4 is excluded. Unique visitors, bounce rate, channel breakdown and completeness are not established by these aggregates.`,
    connection: traffic.connection,
  }
}
