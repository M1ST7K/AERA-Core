import { siteTrafficForPeriod } from '@aera/metrics'
import type { CanonicalRecord, Connection, Period } from '@aera/domain'

export type AnalyticsProvider = 'metrica' | 'ga4'

/** Only explicit provider traffic questions use this deterministic first-party path.
 * A connection-management or generic metrics question keeps its normal ASK router. */
export function analyticsTrafficQuestion(message: string): AnalyticsProvider | null {
  if (
    !message.trim() ||
    message.length > 500 ||
    /(?:подключ|переподключ|авторизац|oauth|настрой|connect|authorize|setup)/iu.test(message)
  )
    return null
  // A source audit mentioning another integration must keep its multi-source route.
  if (/(?:airtable|мой\s*склад|moysklad|синхронизац|ошибк|sync|errors?)/iu.test(message))
    return null
  // Visits/page views are NOT sales, marketing attribution, money or orders.
  if (
    /(?:продаж|выручк|доход|товар|заказ|покупк|оплат|sales|revenue|profit|purchases?|orders?)/iu.test(
      message,
    )
  )
    return null
  // Without a provider selector, a mixed-provider request needs the general Ask router.
  if (
    /(?:яндекс\s*метрик|yandex\s*metrica|метрик[иаыуеой]?)/iu.test(message) &&
    /(?:google\s*analytics|ga4|гугл\s*аналитик)/iu.test(message)
  )
    return null
  const traffic =
    /(?:посещ|визит|просмотр|посетител|трафик|статистик|аналитик|цифр|данные|traffic|visits?|views?|users?|analytics|reports?)/iu.test(
      message,
    )
  if (!traffic) return null
  if (/(?:яндекс\s*метрик|yandex\s*metrica|метрик[иаыуеой]?)/iu.test(message)) return 'metrica'
  if (/(?:google\s*analytics|ga4|гугл\s*аналитик)/iu.test(message)) return 'ga4'
  return null
}

function totalSafe(rows: readonly CanonicalRecord[], field: 'views'): number | null {
  if (rows.length === 0) return null
  let total = 0
  for (const row of rows) {
    const value = row.attributes[field]
    // Even one missing/invalid report makes the sum unverified; never show partial
    // page views as if they represented the entire requested period.
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
    total += value
    if (!Number.isSafeInteger(total)) return null
  }
  return total
}

/**
 * Read ONLY canonical aggregates already stored for the requesting tenant.
 * Neither OAuth scopes nor health imply complete datasets; never sum GA4 and Metrica.
 * In particular, summing per-day or per-source activeUsers is NOT a unique user count
 * over the whole period, and the raw traffic-source dimension is not mapped to a trusted
 * first-party breakdown in this version.
 */
export function observedProviderTraffic(input: {
  workspaceId: string
  provider: AnalyticsProvider
  connections: readonly Connection[]
  records: readonly CanonicalRecord[]
  period: Period
  days: number
  locale: 'ru' | 'en'
}): { answer: string; source: Connection | null } {
  const template = input.provider === 'metrica' ? 'yandex_metrica' : 'google-analytics'
  const providerLabel = input.provider === 'metrica' ? 'Яндекс Метрики' : 'Google Analytics 4'
  const sourceLabel = input.provider === 'metrica' ? 'Yandex Metrica' : 'Google Analytics 4'
  const allowed = input.connections.filter(
    (connection) =>
      connection.workspaceId === input.workspaceId &&
      connection.providerKey === 'rest-api' &&
      connection.config?.['template'] === template &&
      connection.health.status !== 'disconnected',
  )
  const records = input.records.filter(
    (record) => record.workspaceId === input.workspaceId && !record.deleted,
  )
  const traffic = siteTrafficForPeriod(allowed, records, input.period)
  if (!traffic.connection)
    return {
      source: null,
      answer:
        input.locale === 'ru'
          ? `Подключённый источник ${providerLabel} не найден. Проверьте список источников AERA.`
          : `No connected ${sourceLabel} source was found. Check AERA Connections.`,
    }
  if (traffic.visits === null)
    return {
      source: traffic.connection,
      answer:
        input.locale === 'ru'
          ? `${providerLabel} подключена, но в AERA нет сохранённых наблюдений посещаемости за последние ${input.days} дней. Статус подключения не подтверждает загрузку данных. Проверьте задания синхронизации и доступность отчёта провайдера.`
          : `${sourceLabel} is connected, but AERA has no stored traffic observations for the last ${input.days} days. Connection health does not prove data ingestion; check sync jobs and report access.`,
    }
  const views = totalSafe(traffic.records, 'views')
  const viewsRu = views === null ? 'нет подтверждённого значения' : String(views)
  const viewsEn = views === null ? 'unavailable' : String(views)
  const answer =
    input.locale === 'ru'
      ? `По сохранённым отчётам ${providerLabel} за последние ${input.days} дней: посещения — ${traffic.visits}; просмотры страниц — ${viewsRu}. Это данные, уже синхронизированные в AERA, а не прямое чтение кабинета в момент ответа. Уникальных посетителей за весь период и разбивки по каналам здесь нет: нельзя складывать уникальных посетителей по дням и выдавать результат за людей за месяц. Полнота отчёта и права на другие метрики отдельно не подтверждены.`
      : `From the ${sourceLabel} reports stored in AERA for the last ${input.days} days: visits — ${traffic.visits}; page views — ${viewsEn}. These are synchronized observations, not a fresh provider API call. Period-unique visitors and channel breakdown are not available: daily unique counts cannot be summed into a monthly unique audience. Upstream completeness and other metric permissions are not verified.`
  return { source: traffic.connection, answer }
}
