import type { DrizzleMoyskladReadStore } from '@aera/db'
import type { WorkspaceRepository } from '@aera/ingestion'
import { isConnectedMoysklad } from './ask-aera-product-coverage'
import { moyskladCollection } from './moysklad-read'

export type AskMoyskladScopeReader = Pick<DrizzleMoyskladReadStore, 'grantSummary' | 'coverage'> &
  Partial<Pick<DrizzleMoyskladReadStore, 'retailPositionCoverage'>>

export type AskMoyskladScopeMode = 'permissions' | 'coverage'

/** An explicit MoySklad question: do not hijack general analytics or product sales. */
export function moyskladScopeQuestion(message: string): AskMoyskladScopeMode | null {
  if (
    message.length > 500 ||
    !/(?:мой\s*склад|мое?го\s*склад|мо[её]м\s*склад|moysklad)/iu.test(message)
  )
    return null
  // MoySklad metadata is only one provider. A request about multiple integrations must
  // continue through the general source router rather than returning only its archive grant.
  if (
    /(?:airtable|айртейбл|аиртейбл|yandex|яндекс|metrica|метрик|директ|(?:^|\W)direct(?:\W|$)|ga4|google|гугл|bitrix|битрикс|amocrm|hubspot)/iu.test(
      message,
    )
  )
    return null
  if (
    /(?:синхронизац|загруз|загруж|импорт|покрыти|полнот|progress|sync|import|stored)/iu.test(
      message,
    )
  )
    return 'coverage'
  if (
    /(?:разрешени|доступ|прав[ао]|согласи|grant|permissions?|access|что\s+(?:вид|мож)|какие\s+данные)/iu.test(
      message,
    )
  )
    return 'permissions'
  return null
}

type ScopeAnswer = {
  answer: string
  source: Awaited<ReturnType<WorkspaceRepository['listConnections']>>[number] | null
}

/**
 * Owner-only, metadata-only inspection of the existing scoped archive grant.
 * No provider credentials, ciphertext or customer rows are returned or passed to an LLM.
 */
export async function answerMoyskladScope(input: {
  repo: WorkspaceRepository
  reader?: AskMoyskladScopeReader
  mode: AskMoyskladScopeMode
  locale: 'ru' | 'en'
  at: Date
}): Promise<ScopeAnswer> {
  const russian = input.locale === 'ru'
  const unavailable = russian
    ? 'Проверка разрешений архива МойСклад сейчас недоступна. Это не означает, что доступ не предоставлен.'
    : 'MoySklad archive permission inspection is currently unavailable; this does not mean access was denied.'
  if (!input.reader) return { answer: unavailable, source: null }
  const connected = (await input.repo.listConnections()).filter(isConnectedMoysklad)
  if (connected.length !== 1)
    return {
      answer:
        connected.length === 0
          ? russian
            ? 'Подтверждённое подключение МойСклад не найдено.'
            : 'No verified MoySklad connection found.'
          : russian
            ? 'Подключено несколько аккаунтов МойСклад. Уточните подключение.'
            : 'Multiple MoySklad accounts: select a connection.',
      source: null,
    }
  const source = connected[0]!
  const identity = { workspaceId: input.repo.workspaceId, connectionId: source.id }
  const grant = await input.reader.grantSummary({ ...identity, at: input.at.toISOString() })
  if (!grant)
    return {
      answer: russian
        ? 'Для этого подключения сейчас нет действующего согласия на архивное чтение МойСклад.'
        : 'No active MoySklad archive read consent is recorded for this connection.',
      source,
    }
  // Never turn arbitrary stored categories into a free-form data/SQL/URL read tool.
  if (grant.collections.length > 60 || grant.collections.some((name) => !moyskladCollection(name)))
    return { answer: unavailable, source: null }

  const rows: Array<{ key: string; stored: number; total: number | null; state: string }> = []
  if (input.mode === 'coverage') {
    for (let offset = 0; offset < grant.collections.length; offset += 8) {
      const batch = await Promise.all(
        grant.collections.slice(offset, offset + 8).map(async (key) => {
          const coverage = await input.reader!.coverage({ ...identity, collection: key })
          return {
            key,
            stored: coverage.storedCount,
            total: coverage.reportedTotal,
            state: coverage.state,
          }
        }),
      )
      rows.push(...batch)
    }
  }
  // A read may race with expiry, revoke or re-consent: hide all grant/coverage detail then.
  const latest = await input.reader.grantSummary({ ...identity, at: new Date().toISOString() })
  if (
    !latest ||
    grant.approvedAt !== latest.approvedAt ||
    grant.expiresAt !== latest.expiresAt ||
    grant.collections.length !== latest.collections.length ||
    grant.collections.some((name, index) => name !== latest.collections[index])
  )
    return {
      answer: russian
        ? 'Разрешения МойСклад изменились во время проверки. Повторите запрос.'
        : 'MoySklad consent changed while reading. Please retry.',
      source: null,
    }

  if (input.mode === 'permissions')
    return {
      source,
      answer: russian
        ? 'МойСклад подключён. Владелец AERA разрешил архивное чтение ' +
          grant.collections.length +
          ' категорий до ' +
          grant.expiresAt +
          ': ' +
          grant.collections.join(', ') +
          '. Это согласие AERA, а не доказательство всех прав токена МойСклад или разрешение отправлять документы в ИИ.'
        : 'MoySklad connected. The owner approved archive reads of ' +
          grant.collections.length +
          ' categories until ' +
          grant.expiresAt +
          ': ' +
          grant.collections.join(', ') +
          '. This is AERA consent, not proof of every provider-token scope or permission to disclose records to AI.',
    }
  const exhausted = rows.filter((row) => row.state === 'page_exhausted_unverified').length
  const incomplete = rows.filter((row) => row.state !== 'page_exhausted_unverified')
  const counts = rows
    .map((row) => row.key + '=' + row.stored + (row.total === null ? '/?' : '/' + row.total))
    .join(', ')
  return {
    source,
    answer: russian
      ? 'МойСклад: разрешено ' +
        grant.collections.length +
        ' категорий. ' +
        'Страницы прочитаны до конца для ' +
        exhausted +
        ' из ' +
        rows.length +
        '; незавершённых или изменившихся: ' +
        incomplete.length +
        '. ' +
        'Сохранённые строки / число, сообщённое API: ' +
        counts +
        '. ' +
        'Вложенные позиции документов учитываются отдельно. ВНИМАНИЕ: исчерпание страниц не подтверждает независимую сверку исходных данных, корректность периода или право передавать архив в ИИ.'
      : 'MoySklad: ' +
        grant.collections.length +
        ' consented categories; ' +
        exhausted +
        ' of ' +
        rows.length +
        ' collection pages exhausted, ' +
        incomplete.length +
        ' partial/changed. Stored rows / API-reported totals: ' +
        counts +
        '. Document positions are separate. Exhausted pages are not independent source/period reconciliation or AI disclosure consent.',
  }
}
