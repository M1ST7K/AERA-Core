import type { DeliveryResult } from './delivery'

/**
 * Every place AERA can deliver a signal or a report. Content is written once as AERA rich text
 * (the small HTML subset Telegram accepts: <b>, <i>, <a>, escaped text) and each channel formats
 * it for itself. Sending stays with the channel's adapter; the outcome is the shared
 * {@link DeliveryResult}.
 */
export const DELIVERY_CHANNELS = ['cabinet', 'web_push', 'telegram', 'max', 'email'] as const
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number]

/**
 * Channels a cabinet notice is copied to, besides the feed and browser push. Telegram retains
 * its separate business digest scheduler: ONLY trial notices are copied here, so revenue
 * digests and critical signals are never duplicated.
 */
export const NOTICE_COPY_CHANNELS = ['max', 'email', 'telegram'] as const
export type NoticeCopyChannel = (typeof NOTICE_COPY_CHANNELS)[number]

/** A cabinet notice: plain title and body, and an optional path inside the cabinet. */
export type ChannelNotice = { title: string; body: string; link: string | null }

export type FormattedMessage = {
  /** Email subject; null for chat channels and Web Push. */
  subject: string | null
  text: string
  format: 'html' | 'plain'
}

export const MAX_CHAT_TEXT = 4000
export const WEB_PUSH_REPORT_TEXT = 320
const MAX_SUBJECT = 150

/** AERA rich text as plain text: tags dropped, entities decoded, blank runs collapsed. */
export function richTextToPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join('\n')
    .trim()
}

function escapeRich(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** A cabinet path made absolute; anything but a plain path ("/…", not "//…") is dropped. */
export function cabinetUrl(baseUrl: string, link: string | null): string | null {
  if (!link || !link.startsWith('/') || link.startsWith('//')) return null
  return `${baseUrl.replace(/\/+$/, '')}${link}`
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

function subjectLine(value: string): string {
  return cut(value.replace(/\s+/g, ' ').trim(), MAX_SUBJECT)
}

const OPEN = { ru: 'Открыть в AERA', en: 'Open in AERA' } as const
const SETTINGS = {
  ru: 'Какие уведомления приходят на почту, меняется в настройках',
  en: 'Choose which notifications reach your email in settings',
} as const

/** One notice for one channel. */
export function formatNotice(
  channel: Exclude<DeliveryChannel, 'cabinet'>,
  notice: ChannelNotice,
  options: { baseUrl: string; lang: 'ru' | 'en' },
): FormattedMessage {
  const url = cabinetUrl(options.baseUrl, notice.link)
  if (channel === 'web_push')
    return {
      subject: null,
      text: notice.body.split('\n').slice(0, 3).join('\n'),
      format: 'plain',
    }
  if (channel === 'telegram') {
    const link = url ? `\n\n<a href="${escapeRich(url)}">${OPEN[options.lang]}</a>` : ''
    return {
      subject: null,
      text: `<b>${escapeRich(notice.title)}</b>\n\n${escapeRich(notice.body)}${link}`,
      format: 'html',
    }
  }
  if (channel === 'max') {
    const link = url ? `\n\n${OPEN[options.lang]}: ${url}` : ''
    return {
      subject: null,
      text: `${cut(`${notice.title}\n\n${notice.body}`, MAX_CHAT_TEXT - link.length)}${link}`,
      format: 'plain',
    }
  }
  const settings = cabinetUrl(options.baseUrl, '/account/notifications')!
  return {
    subject: subjectLine(notice.title),
    text: [
      notice.body,
      ...(url ? ['', `${OPEN[options.lang]}: ${url}`] : []),
      '',
      '—',
      `${SETTINGS[options.lang]}: ${settings}`,
    ].join('\n'),
    format: 'plain',
  }
}

/** One report, rendered once as AERA rich text, for one delivery surface. */
export function formatReport(
  channel: 'telegram' | 'max' | 'email' | 'web_push',
  richText: string,
  subject: string,
): FormattedMessage {
  if (channel === 'telegram') return { subject: null, text: richText, format: 'html' }
  const text = richTextToPlain(richText)
  if (channel === 'max') return { subject: null, text: cut(text, MAX_CHAT_TEXT), format: 'plain' }
  if (channel === 'web_push')
    return { subject: null, text: cut(text, WEB_PUSH_REPORT_TEXT), format: 'plain' }
  return { subject: subjectLine(subject), text, format: 'plain' }
}

export const NOTICE_DELIVERY_MAX_ATTEMPTS = 3
export const NOTICE_DELIVERY_STATUSES = ['sent', 'retrying', 'sending', 'failed', 'unknown'] as const
export type NoticeDeliveryStatus = (typeof NOTICE_DELIVERY_STATUSES)[number]

export type NoticeDeliveryOutcome = {
  status: Exclude<NoticeDeliveryStatus, 'sending'>
  code: string | null
  providerMessageId: string | null
  /** When to try again; set only while retrying. */
  nextAttemptAt: string | null
}

/**
 * What a send proved, as a stored status. A retryable failure is tried again (1, then 5 minutes)
 * up to {@link NOTICE_DELIVERY_MAX_ATTEMPTS} attempts. An unknown outcome is never retried: the
 * message may have arrived, and a blind retry could send it twice. `sending` is persisted by the
 * queue immediately before a retry leaves the process and is never returned by this function.
 */
export function noticeDeliveryOutcome(
  result: DeliveryResult,
  attempts: number,
  at: Date,
): NoticeDeliveryOutcome {
  if (result.kind === 'accepted')
    return {
      status: 'sent',
      code: null,
      providerMessageId: result.providerMessageId,
      nextAttemptAt: null,
    }
  if (result.kind === 'retryable' && attempts < NOTICE_DELIVERY_MAX_ATTEMPTS)
    return {
      status: 'retrying',
      code: result.code,
      providerMessageId: null,
      nextAttemptAt: new Date(at.getTime() + (attempts <= 1 ? 60_000 : 300_000)).toISOString(),
    }
  return {
    status: result.kind === 'unknown' ? 'unknown' : 'failed',
    code: result.code ?? (result.kind === 'retryable' ? 'RETRY_EXHAUSTED' : null),
    providerMessageId: null,
    nextAttemptAt: null,
  }
}
