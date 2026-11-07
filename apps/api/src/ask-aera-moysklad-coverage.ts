import type { MoyskladGrantCoverage } from '@aera/db'

/** Dedicated permission/coverage intent: no Cloud.ru prompt and no raw customer rows. */
export function isMoyskladCoverageQuestion(message: string): boolean {
  if (message.length > 500) return false
  const text = message.toLocaleLowerCase()
  const source = /мой\s*склад|мойсклад|moy.?sklad|my.?warehouse/iu.test(text)
  const coverage = /разрешени|прав[ао]|доступ|видишь|видно|доступн|категори|охват|синхрониз|загружен|какие.{0,30}данн|what.{0,30}(?:access|read|permissions)|coverage|permissions|grants/iu.test(text)
  return source && coverage
}

export function renderMoyskladCoverage(input: {
  locale: 'ru' | 'en'
  permitted: boolean
  connected: boolean
  reports: Array<MoyskladGrantCoverage | null>
}): string {
  const en = input.locale === 'en'
  if (!input.permitted) return en
    ? 'I cannot inspect MoySklad access here without active owner role and both analytics.read and integrations.read.'
    : 'Без активной роли владельца и прав analytics.read + integrations.read я не могу показывать разрешения и объём данных МойСклад.'
  if (!input.connected) return en
    ? 'There is no active validated MoySklad connection in this workspace.'
    : 'В этом пространстве нет активного проверенного подключения МойСклад.'
  if (input.reports.length !== 1) return en
    ? 'Several MoySklad accounts were found or access could not be uniquely determined. Select one connection; no accounts were combined.'
    : 'Найдено несколько подключений МойСклад или источник неоднозначен. Выберите одно подключение: данные разных аккаунтов не объединены.'
  const report = input.reports[0]
  if (!report) return en
    ? 'MoySklad is connected, but a currently active owner-approved encrypted read grant is unavailable. This is not evidence of denied provider permissions.'
    : 'МойСклад подключён, но действующее согласие владельца на зашифрованный архив недоступно. Это не означает, что МойСклад отказал в правах.'
  const scanned = report.collections.filter((item) => item.state === 'page_exhausted_unverified').length
  const base = report.collections.map((item) =>
    `${item.key}: ${item.storedCount} [${item.state}]`).join('; ')
  const summary = en
    ? `Owner-approved archive categories: ${report.collections.length}. Stored encrypted rows (including nested positions): ${report.storedRows}. Document-position checkpoints: ${report.positionDocuments}; stored position rows: ${report.positionRows}. Base categories with exhausted pages: ${scanned}/${report.collections.length}. All counts are observed, NOT a verified provider total. Expiry: ${report.expiresAt}. No raw records or tokens were sent to an AI model.\n`
    : `Владелец разрешил архивировать ${report.collections.length} категорий МойСклад. В зашифрованном хранилище ${report.storedRows} записей, включая ${report.positionRows} позиций документов (${report.positionDocuments} документов с контрольными точками). Страницы основных категорий прочитаны: ${scanned}/${report.collections.length}. Это наблюдаемые данные, НЕ проверенные итоги МойСклад. Согласие действует до ${report.expiresAt}. Сырые документы и токены не передавались модели.\n`
  return summary + (en ? 'Read categories (stored rows and scan state): ' : 'Разрешённые категории (записей и статус): ') + base
}
