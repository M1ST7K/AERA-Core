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

/** Explain the actual, consent-checked archive stage; never turn a green connection
 * into an invented sales ranking or a promise that merely waiting will fix it. */
export function productSalesCoverageDiagnostic(
  reason: string | null,
  locale: 'ru' | 'en',
  positions: readonly { documentsScheduled: number; documentsPending: number; storedPositionRows: number }[] = [],
  missingCollections: readonly string[] = [],
): string {
  const ru = locale === 'ru'
  const noRank = ru
    ? 'Достоверный рейтинг самых продаваемых товаров пока нельзя вычислить.'
    : 'A verified best-selling products ranking is not yet available.'
  const details: Record<string, [string, string]> = {
    MOYSKLAD_NOT_CONNECTED: [
      'В этой компании не найдено активное подключение МойСклад.',
      'No active MoySklad source was found in this workspace.',
    ],
    MULTIPLE_MOYSKLAD_CONNECTIONS: [
      'Аккаунтов МойСклад несколько; требуется выбрать источник, иначе данные разных компаний можно смешать.',
      'There are multiple MoySklad sources; choose one before comparing products.',
    ],
    OWNER_ARCHIVE_INSPECTION_REQUIRED: [
      'Для проверки архива товарных позиций нужен доступ владельца рабочего пространства.',
      'Workspace-owner access is required to inspect product archive coverage.',
    ],
    ARCHIVE_POSITION_COVERAGE_READER_UNAVAILABLE: [
      'Проверка позиций документов не включена на сервере. Ожидание или переподключение не устранит это.',
      'Document line-item coverage checking is not enabled on the server. Reconnecting will not fix it.',
    ],
    OWNER_ARCHIVE_CONSENT_MISSING: [
      'Нет действующего согласия владельца на чтение архива МойСклад. Нужно разрешить необходимые категории в настройках источника.',
      'There is no active owner grant for the MoySklad archive. Enable the required categories in source settings.',
    ],
    ARCHIVE_COLLECTIONS_NOT_GRANTED: [
      'Разрешены не все категории архива, необходимые для сверки товаров и возвратов.',
      'Not all archive collections required to reconcile product sales and returns were granted.',
    ],
    RETAIL_POSITIONS_NOT_FULLY_IMPORTED: [
      'Позиции документов продаж и возвратов ещё не импортированы полностью. Проверьте задания синхронизации и их ошибки.',
      'Sales and return document lines have not finished importing. Check sync jobs and errors.',
    ],
    PRODUCT_SALES_RECONCILIATION_NOT_VERIFIED: [
      'Позиции сохранены, но их количество и связи с товарами не сверены с первоисточником. Рейтинг без сверки будет недостоверным.',
      'Line items are stored, but their totals and product identities have not been reconciled with the provider.',
    ],
    ARCHIVE_GRANT_CHANGED_DURING_READ: [
      'Разрешения архива изменились во время проверки. Повторите запрос.',
      'Archive permissions changed during the check. Retry.',
    ],
  }
  const detail = details[reason ?? '']
  const message = detail ? detail[ru ? 0 : 1] : (ru
    ? 'Покрытие товарных позиций и возвратов не подтверждено; проверьте состояние импорта и права чтения.'
    : 'Sales and return line-item coverage is unverified; inspect import and read permissions.')
  const pending = positions.reduce((sum, p) => sum + p.documentsPending, 0)
  const stored = positions.reduce((sum, p) => sum + p.storedPositionRows, 0)
  const progress = positions.length
    ? ru
      ? ` По данным архива: сохранено позиций ${stored}, документов в ожидании ${pending}. Это не проверка полноты.`
      : ` Archive metadata: ${stored} stored positions, ${pending} pending documents. This does not establish completeness.`
    : ''
  const missing = missingCollections.length
    ? ru
      ? ` Не разрешены категории: ${missingCollections.join(', ')}.`
      : ` Missing archive categories: ${missingCollections.join(', ')}.`
    : ''
  return [noRank, message + progress + missing].join(' ')
}
