import type { AskAeraLocale } from '@aera/contracts/ask-aera'
import { validAskRestResourceArgs, type AskRestResourceArgs,
  type AskRestResourceResult } from './ask-aera-source-native'
import { escapeHtml } from './telegram-text'

const GRAMMAR =
  /^(?:покажи|выведи|получи|show|list)\s+(?:поля|fields?)\s+(.+?)\s+(?:ресурс(?:а|е)?|resource)\s+([a-z][a-z0-9_]{0,39})\s+(?:источник(?:а|е)?|интеграци(?:и|я)|source|connection)\s+([A-Za-z0-9_-]{1,128})(?:\s+(?:страниц(?:а|у|е)|page)\s+([0-9]{1,5}))?[.!?]?\s*$/iu

/**
 * Explicit first-party chat grammar over the existing SOURCE-native read tool.
 * A conversational turn NEVER supplies arbitrary URLs, SQL, provider methods,
 * unknown nested fields, owner approvals or OAuth credentials.
 *
 * Example: "Покажи поля name, amount ресурса orders источника conn_shopify".
 * Entity and connection IDs must be stated by the owner, never inferred from
 * a possibly duplicated display name or untrusted provider-supplied content.
 */
export function askRestNativeQuestion(message: string): AskRestResourceArgs | null {
  if (message.length === 0 || message.length > 500 ||
      /[\u0000-\u001f\u007f]/u.test(message))
    return null
  const m = GRAMMAR.exec(message.trim())
  if (!m) return null
  const fields = m[1]!.split(',').map((field) => field.trim())
  // A chat response is intentionally narrower than the typed 16-field API.
  if (fields.length === 0 || fields.length > 4) return null
  const number = m[4] === undefined ? undefined : Number(m[4])
  const args = {
    connectionId: m[3]!, resourceKey: m[2]!, fields,
    ...(number === undefined ? {} : { page: number }),
  }
  return validAskRestResourceArgs(args) ? args : null
}

function statusExplanation(result: AskRestResourceResult, locale: AskAeraLocale): string | null {
  const ru: Record<AskRestResourceResult['state'], string | null> = {
    not_consented: 'Нет отдельного действующего разрешения владельца на этот ресурс и поля. Согласие выдаётся только через авторизованный Core API, не сообщением в чате.',
    permission_denied: 'Провайдер отклонил право чтения (HTTP 403). Это не означает, что данных у него нет.',
    rate_limited: 'Провайдер ограничил частоту запросов (HTTP 429). Данные не считаются пустыми.',
    auth_expired: 'Действующая авторизация источника не позволяет выполнить запрос. Возможно, нужно переподключение.',
    provider_unavailable: 'Не удалось получить ответ провайдера. Данные не считаются пустыми.',
    unsupported: 'Этот ресурс или режим чтения пока не поддержан безопасным REST-адаптером.',
    unverified: null,
  }
  const en: Record<AskRestResourceResult['state'], string | null> = {
    not_consented: 'No active, separate owner consent for this resource and field set. Consent must be issued through authenticated Core API, not via chat.',
    permission_denied: 'Provider read permission denied (HTTP 403). This is not evidence of zero records.',
    rate_limited: 'Provider rate limited the read (HTTP 429). This is not an empty dataset.',
    auth_expired: 'Source authorization is insufficient or expired. Reconnection may be required.',
    provider_unavailable: 'Provider read failed. Do not interpret this as an empty dataset.',
    unsupported: 'This resource/read mode has no accepted safe REST adapter yet.',
    unverified: null,
  }
  return (locale === 'ru' ? ru : en)[result.state]
}

function fieldDisplay(value: string | number | boolean | null): string {
  if (value === null || value === undefined) return '—'
  return escapeHtml(String(value).slice(0, 56))
}

/**
 * At most six visible rows, four selected scalar fields and 56 characters
 * per value; safe for Telegram/MAX as well as web chat. Always communicate
 * partiality, read provenance, and no verified upstream totals or model use.
 */
export function renderAskRestNativeAnswer(
  args: AskRestResourceArgs,
  result: AskRestResourceResult,
  locale: AskAeraLocale,
): string {
  const ru = locale === 'ru'
  const title = ru
    ? '<b>Данные подключённого ресурса — только с разрешения владельца</b>'
    : '<b>Connected resource — owner-consented first-party read</b>'
  const scope = escapeHtml(args.connectionId) + ' / ' + escapeHtml(args.resourceKey)
  const detail = statusExplanation(result, locale)
  const evidence = ru
    ? 'Это ограниченная страница живого API. Полнота данных, все разрешения токена и точность финансовых выводов не подтверждены. Полученные значения не передавались языковой модели.'
    : 'This is a bounded live API page. Full dataset coverage, all token permissions and financial correctness are not verified. Values were not sent to a language model.'
  if (detail)
    return [title, scope, escapeHtml(detail), evidence].join('\n')
  const shown = result.rows.slice(0, 6)
  const rows = shown.map((row, i) =>
    String(i + 1) + '. ' + args.fields.map((field) =>
      escapeHtml(field) + ': ' + fieldDisplay(row.fields[field] ?? null),
    ).join(' · '))
  const empty = ru
    ? 'В полученной странице записей нет; это не доказывает отсутствие данных у провайдера.'
    : 'No records in the fetched page; this does not prove the provider has no data.'
  const partial = result.rows.length > shown.length
    ? (ru
        ? 'Показаны первые 6 из ' + result.rows.length + ' записей страницы. Остальные доступны через типизированный Core API.'
        : 'Showing the first 6 of ' + result.rows.length + ' page records. Inspect the rest via typed Core API.')
    : ''
  const more = result.nextPage !== null
    ? (ru
        ? 'У провайдера возможна следующая страница; используйте Core API с page=' + result.nextPage + '.'
        : 'A next page may be available; use Core API with page=' + result.nextPage + '.')
    : ''
  return [
    title, scope,
    ...(rows.length ? rows : [empty]),
    ...(partial ? [partial] : []),
    ...(more ? [more] : []),
    evidence,
  ].join('\n')
}
