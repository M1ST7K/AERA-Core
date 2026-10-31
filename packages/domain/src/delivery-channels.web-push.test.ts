import { describe, expect, it } from 'vitest'
import { formatReport, WEB_PUSH_REPORT_TEXT } from './delivery-channels'

describe('web-push report formatting', () => {
  it('removes Telegram markup and keeps a short preview', () => {
    const rich = `<b>Ежедневный отчёт</b>\n<i>Ромашка · Продажи</i>\n\n${'x'.repeat(500)}`
    const message = formatReport('web_push', rich, 'Ежедневный отчёт')
    expect(message).toMatchObject({ subject: null, format: 'plain' })
    expect(message.text).not.toContain('<b>')
    expect(message.text.length).toBeLessThanOrEqual(WEB_PUSH_REPORT_TEXT)
  })
})
