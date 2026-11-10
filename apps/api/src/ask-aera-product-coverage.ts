import { parseRestConfig, REST_CONNECTOR_KEY } from '@aera/connector-rest'
import type { CanonicalRecord, Connection } from '@aera/domain'

/** Exact business intent, not a generic revenue or completed-deals question. */
export function isProductSalesRankingQuestion(message: string): boolean {
  if (message.length > 500) return false
  const text = message.toLocaleLowerCase()
  const product = /товар|номенклатур|артикул|продукт|sku|products?|items?|best.?seller/iu.test(text)
  const rank =
    /сам.{0,25}прода|топ|рейтинг|популярн|лидер|востребован|прода.{0,28}(?:лучше|больше|чаще|всего)|лучше.{0,28}прода|больше.{0,28}прода|best.?sell|most.?sold|top.?sell|best.?perform/iu.test(
      text,
    )
  return product && rank
}

/** Provider identity is derived solely from validated saved config, not displayName. */
export function isConnectedMoysklad(connection: Connection): boolean {
  if (connection.providerKey !== REST_CONNECTOR_KEY || connection.health.status === 'disconnected')
    return false
  const parsed = parseRestConfig(connection.config ?? {})
  return (
    parsed.ok &&
    parsed.value.template === 'moysklad' &&
    parsed.value.baseUrl === 'https://api.moysklad.ru/api/remap/1.2' &&
    (parsed.value.auth.kind === 'bearer' || parsed.value.auth.kind === 'basic')
  )
}

/** A source connection/consent or partial archive is NOT product-sales coverage. */
export function unverifiedProductSalesMessage(connected: boolean, locale: 'ru' | 'en'): string {
  if (locale === 'en')
    return connected
      ? 'MoySklad is connected. Stored orders or line items are not proof that all product sales and returns were independently reconciled for this period. A verified best-seller cannot be named from connection health alone. Do not reconnect MoySklad: inspect the actual archive coverage and its reconciliation status.'
      : 'Verified product-level sale and return line items are not available for this workspace. AERA cannot rank products by sales yet. Check source coverage and explicit read permissions.'
  return connected
    ? 'МойСклад уже подключён. Наличие заказов и товарных позиций в AERA не доказывает, что продажи и возвраты за выбранный период независимо сверены с провайдером. Пока такой проверки нет, достоверный ТОП товаров назвать нельзя. Переподключать МойСклад не нужно: необходима проверка фактического покрытия архива и статуса сверки, а не предположение о продолжающейся загрузке.'
    : 'В AERA пока нет подтверждённых товарных позиций продаж и возвратов для расчёта рейтинга. Проверьте доступность источника, разрешения чтения и завершение загрузки. Без сверки называть товары-лидеры нельзя.'
}

/**
 * Recognize a request for the *stored product catalog*, not sales rankings,
 * quantity on hand, live stock, supplier prices, or a provider-wide total.
 */
export function moyskladCatalogQuestion(message: string): 'count' | 'coverage' | null {
  if (!message.trim() || message.length > 500) return null
  if (!/(?:мой[\s-]*склад|мо(?:ем|ём|ему|его|им)\s+склад|moy[\s-]*sklad)/iu.test(message))
    return null
  if (
    /(?:продаж|продан|продаю|продаёт|заказ|выруч|оборот|доход|платеж|оплат|отгруз|возврат|остатк|в\s+наличии|цена|цены|стоимост)/iu.test(
      message,
    )
  )
    return null
  if (
    /(?:сколько|количеств|число|посчитай|сосчитай)/iu.test(message) &&
    /(?:товар|продукт|номенклатур|карточ)/iu.test(message)
  )
    return 'count'
  if (
    /(?:какие\s+данные|какая\s+информац|что\s+(?:видно|загружено|сохранено|есть)|каков\s+состав\s+каталог|каталог\s+товар)/iu.test(
      message,
    )
  )
    return 'coverage'
  return null
}

/** Only observed, non-deleted canonical product rows of one tenant and source count.
 * AERA canonical cards are not live warehouse balances or complete provider catalog. */
export function storedMoyskladProductCount(
  workspaceId: string,
  connectionId: string,
  records: readonly CanonicalRecord[],
): number {
  return records.filter(
    (record) =>
      record.workspaceId === workspaceId &&
      record.connectionId === connectionId &&
      record.canonicalType === 'product_or_service' &&
      !record.deleted,
  ).length
}
