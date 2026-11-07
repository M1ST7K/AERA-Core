import { parseRestConfig, REST_CONNECTOR_KEY } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'

/** Exact business intent, not a generic revenue or completed-deals question. */
export function isProductSalesRankingQuestion(message: string): boolean {
  if (message.length > 500) return false
  const text = message.toLocaleLowerCase()
  const product = /товар|номенклатур|артикул|продукт|sku|products?|items?|best.?seller/iu.test(text)
  const rank = /сам.{0,25}прода|топ|рейтинг|популярн|лидер|востребован|прода.{0,28}(?:лучше|больше|чаще|всего)|лучше.{0,28}прода|больше.{0,28}прода|best.?sell|most.?sold|top.?sell|best.?perform/iu.test(text)
  return product && rank
}

/** Provider identity is derived solely from validated saved config, not displayName. */
export function isConnectedMoysklad(connection: Connection): boolean {
  if (connection.providerKey !== REST_CONNECTOR_KEY ||
      connection.health.status === 'disconnected') return false
  const parsed = parseRestConfig(connection.config ?? {})
  return parsed.ok && parsed.value.template === 'moysklad' &&
    parsed.value.baseUrl === 'https://api.moysklad.ru/api/remap/1.2' &&
    (parsed.value.auth.kind === 'bearer' || parsed.value.auth.kind === 'basic')
}

/** A source connection/consent or partial archive is NOT product-sales coverage. */
export function unverifiedProductSalesMessage(connected: boolean, locale: 'ru' | 'en'): string {
  if (locale === 'en') return connected
    ? 'MoySklad is connected. AERA is still importing and verifying product references and the document line items needed to reconcile sales and returns. A healthy connection and archive consent do not mean this data is complete. No reliable top-selling products for a 30-day period can be named yet. Do not reconnect MoySklad: check archive import progress and source reconciliation.'
    : 'Verified product-level sale and return line items are not available for this workspace. AERA cannot rank products by sales yet. Check source coverage and explicit read permissions.'
  return connected
    ? 'МойСклад уже подключён. AERA пока загружает и сверяет номенклатуру и позиции документов продаж и возвратов. Подключение и разрешение на чтение не доказывают полноту импорта. Достоверный ТОП товаров за 30 дней пока рассчитать нельзя. Переподключать МойСклад не нужно — необходимо дождаться завершения импорта и сверки строк продаж и возвратов.'
    : 'В AERA пока нет подтверждённых товарных позиций продаж и возвратов для расчёта рейтинга. Проверьте доступность источника, разрешения чтения и завершение загрузки. Без сверки называть товары-лидеры нельзя.'
}
