import { describe, expect, it } from 'vitest'
import { acceptedDelivery, rejectedDelivery, retryableDelivery, unknownDelivery } from './delivery'
import {
  cabinetUrl,
  formatNotice,
  formatReport,
  MAX_CHAT_TEXT,
  noticeDeliveryOutcome,
  richTextToPlain,
} from './delivery-channels'

const notice = {
  title: 'Клиенты в риске <оттока>',
  body: 'ООО «Ромашка»: нет оплаты 20 дней\nПозвонить сегодня',
  link: '/sales',
}
const options = { baseUrl: 'https://aera-platform.ru/', lang: 'ru' as const }
const AT = new Date('2026-10-30T12:00:00.000Z')

describe('channel formatting', () => {
  it('writes one notice for each channel in its own form', () => {
    expect(formatNotice('telegram', notice, options)).toEqual({
      subject: null,
      format: 'html',
      text: '<b>Клиенты в риске &lt;оттока&gt;</b>\n\nООО «Ромашка»: нет оплаты 20 дней\nПозвонить сегодня\n\n<a href="https://aera-platform.ru/sales">Открыть в AERA</a>',
    })
    const max = formatNotice('max', notice, options)
    expect(max.format).toBe('plain')
    expect(max.text).toContain('Клиенты в риске <оттока>')
    expect(max.text.endsWith('Открыть в AERA: https://aera-platform.ru/sales')).toBe(true)
    const email = formatNotice('email', notice, { ...options, lang: 'en' })
    expect(email.subject).toBe('Клиенты в риске <оттока>')
    expect(email.text).toContain('Open in AERA: https://aera-platform.ru/sales')
    expect(email.text).toContain('https://aera-platform.ru/account/notifications')
    expect(formatNotice('web_push', notice, options).text).toBe(notice.body)
  })

  it('keeps MAX under its limit with the link intact and email subjects on one line', () => {
    const long = { ...notice, body: 'x'.repeat(5000), title: 'a\nb' }
    const max = formatNotice('max', long, options).text
    expect(max.length).toBeLessThanOrEqual(MAX_CHAT_TEXT)
    expect(max.endsWith('https://aera-platform.ru/sales')).toBe(true)
    expect(formatNotice('email', long, options).subject).toBe('a b')
  })

  it('links only to cabinet paths', () => {
    expect(cabinetUrl('https://aera-platform.ru', '/records/people/1')).toBe(
      'https://aera-platform.ru/records/people/1',
    )
    expect(cabinetUrl('https://aera-platform.ru', '//evil.example')).toBeNull()
    expect(cabinetUrl('https://aera-platform.ru', 'https://evil.example')).toBeNull()
    expect(cabinetUrl('https://aera-platform.ru', null)).toBeNull()
  })

  it('sends reports as tags only to Telegram', () => {
    const rich = '<b>Отчёт</b>\n<i>Ромашка · Сделки</i>\n\nВыручка: 10 &amp; 20'
    expect(formatReport('telegram', rich, 'Отчёт').text).toBe(rich)
    expect(formatReport('max', rich, 'Отчёт').text).toBe(
      'Отчёт\nРомашка · Сделки\n\nВыручка: 10 & 20',
    )
    expect(formatReport('email', rich, 'Вечерний\nотчёт')).toMatchObject({
      subject: 'Вечерний отчёт',
      format: 'plain',
    })
    expect(richTextToPlain('<b>a</b>\n\n\n\nb')).toBe('a\n\nb')
  })
})

describe('delivery status', () => {
  it('keeps the provider id of a sent copy', () => {
    expect(noticeDeliveryOutcome(acceptedDelivery('m1'), 1, AT)).toEqual({
      status: 'sent',
      code: null,
      providerMessageId: 'm1',
      nextAttemptAt: null,
    })
  })

  it('retries a passing failure after 1 and 5 minutes, then gives up', () => {
    expect(noticeDeliveryOutcome(retryableDelivery('RATE_LIMITED'), 1, AT)).toMatchObject({
      status: 'retrying',
      nextAttemptAt: '2026-10-30T12:01:00.000Z',
    })
    expect(noticeDeliveryOutcome(retryableDelivery(), 2, AT).nextAttemptAt).toBe(
      '2026-10-30T12:05:00.000Z',
    )
    expect(noticeDeliveryOutcome(retryableDelivery(), 3, AT)).toMatchObject({
      status: 'failed',
      code: 'RETRY_EXHAUSTED',
    })
  })

  it('never retries an unknown outcome or a rejection', () => {
    expect(noticeDeliveryOutcome(unknownDelivery('NETWORK'), 1, AT)).toMatchObject({
      status: 'unknown',
      nextAttemptAt: null,
    })
    expect(noticeDeliveryOutcome(rejectedDelivery('HTTP_403'), 1, AT)).toMatchObject({
      status: 'failed',
      code: 'HTTP_403',
    })
  })
})
