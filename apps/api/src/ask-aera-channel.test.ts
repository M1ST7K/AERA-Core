import { describe, expect, it } from 'vitest'
import { modelTextToPlain, modelTextToTelegramHtml } from './ask-aera-channel'

describe('Ask answers in chat channels', () => {
  it('renders model text as Telegram HTML and escapes markup', () => {
    expect(modelTextToTelegramHtml('Выручка **120 000 ₽**\n- сделок <5>')).toBe(
      'Выручка <b>120 000 ₽</b>\n• сделок &lt;5&gt;',
    )
  })

  it('renders model text as plain text for MAX', () => {
    expect(modelTextToPlain('## Итог\nВыручка **120 000 ₽**\n- сделок 5')).toBe(
      'Итог\nВыручка 120 000 ₽\n• сделок 5',
    )
  })
})
