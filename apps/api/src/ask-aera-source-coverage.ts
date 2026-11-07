import type { ConsentedArchiveCoverage } from '@aera/db'

/** Capability-first read-grant inventory, never documents or provider secrets. */
export function isSourceArchiveCoverageQuestion(message: string): boolean {
  if (message.length > 500) return false
  const text = message.toLocaleLowerCase()
  const source = /источник|интеграц|данн|склад|sklad|архив|категори|коллекци|source|provider|data|warehouse|archive|categor/iu.test(text)
  const coverage = /разрешени|прав[ао]|доступ|видишь|видно|доступн|охват|синхрониз|загружен|что.{0,30}доступ|what.{0,30}(?:access|read|permissions)|coverage|permissions|grants|can.{0,20}see/iu.test(text)
  return source && coverage
}

export function renderSourceArchiveCoverage(input: {
  locale: 'ru' | 'en'
  permitted: boolean
  connected: boolean
  readerAvailable: boolean
  reports: ConsentedArchiveCoverage[]
}): string {
  const en = input.locale === 'en'
  if (!input.permitted) return en
    ? 'The source archive inventory requires the active owner role and analytics.read + integrations.read.'
    : 'Для просмотра разрешений архивов источников нужны активная роль владельца и права analytics.read + integrations.read.'
  // An external consumer may authenticate an owner but have no permission to
  // access archive-grant inventory. That is NOT proof the source consent is absent.
  if (!input.readerAvailable) return en
    ? 'Archive-grant details are available only inside the first-party authenticated AERA cabinet. External clients cannot inspect them without separate disclosure approval.'
    : 'Сведения об архивных разрешениях доступны только в авторизованном кабинете AERA. Внешним клиентам они не раскрываются без отдельного согласия.'
  if (!input.connected) return en
    ? 'No active connected source was found for this workspace.'
    : 'В этом пространстве нет подключённых источников для проверки архива.'
  if (input.reports.length === 0) return en
    ? 'There is no currently active owner-approved archive grant. This does not prove the provider denied access.'
    : 'Действующего согласия владельца на защищённый архив нет. Это не означает, что подключённая система отказала в доступе.'
  if (input.reports.length > 1) return en
    ? 'Several granted archives are present. Select one source; unrelated accounts will not be combined.'
    : 'Найдено несколько разрешённых архивов. Выберите один источник: данные разных подключений не объединяются.'
  const report = input.reports[0]!
  const scanned = report.collections.filter((item) => item.state === 'page_exhausted_unverified').length
  const categories = report.collections.map((item) =>
    `${item.key}: ${item.storedCount} [${item.state}]`).join('; ')
  const summary = en
    ? `Owner-approved archive categories: ${report.collections.length}. Stored encrypted rows, including nested positions: ${report.storedRows}. Position checkpoints: ${report.positionDocuments}; stored position rows: ${report.positionRows}. Base categories with exhausted pages: ${scanned}/${report.collections.length}. These are observed counts, NOT verified provider totals or provider-token permissions. Grant expires: ${report.expiresAt}. No records, tokens or this inventory were sent to an AI model.\n`
    : `Владелец разрешил защищённый архив ${report.collections.length} категорий. Сохранено ${report.storedRows} зашифрованных записей, включая ${report.positionRows} позиций документов (${report.positionDocuments} документов с контрольными точками). Страницы основных категорий прочитаны: ${scanned}/${report.collections.length}. Это наблюдаемые данные, НЕ сверенные итоги источника и НЕ доказательство прав токена на каждый endpoint. Согласие действует до ${report.expiresAt}. Записи, токены и эта сводка не передавались модели.\n`
  return summary + (en ? 'Granted categories (rows and state): ' : 'Разрешённые категории (записей и статус): ') + categories
}
