import { describe, expect, it } from 'vitest'

import { parseAskCrmIntent, parseRubles } from './ask-crm-actions'

describe('Ask CRM intents', () => {
  it('reads the four actions a person asks for in Russian', () => {
    expect(parseAskCrmIntent('Перенеси сделку «Поставка кофе» на этап Переговоры')).toEqual({
      type: 'move_deal',
      deal: 'Поставка кофе',
      stage: 'Переговоры',
    })
    expect(parseAskCrmIntent('переведи сделку Сайт в КП')).toEqual({
      type: 'move_deal',
      deal: 'Сайт',
      stage: 'КП',
    })
    expect(parseAskCrmIntent('Закрой сделку Аудит как успешную')).toEqual({
      type: 'close_deal',
      deal: 'Аудит',
      outcome: 'won',
    })
    expect(parseAskCrmIntent('отметь сделку "Реклама" как проигранную.')).toEqual({
      type: 'close_deal',
      deal: 'Реклама',
      outcome: 'lost',
    })
    expect(parseAskCrmIntent('Поставь сумму сделки Монтаж 150 000 ₽')).toEqual({
      type: 'set_deal_amount',
      deal: 'Монтаж',
      amountMinor: 15_000_000,
    })
    expect(parseAskCrmIntent('создай сделку Обучение отдела на 40 000 руб')).toEqual({
      type: 'create_deal',
      name: 'Обучение отдела',
      amountMinor: 4_000_000,
    })
    expect(parseAskCrmIntent('Создай сделку Консультация')).toEqual({
      type: 'create_deal',
      name: 'Консультация',
      amountMinor: null,
    })
  })

  it('leaves questions alone', () => {
    expect(parseAskCrmIntent('Сколько сделок на этапе переговоры?')).toBeNull()
    expect(parseAskCrmIntent('Почему упала выручка?')).toBeNull()
    expect(parseRubles('0')).toBeNull()
    expect(parseRubles('12 500,50')).toBe(1_250_050)
  })
})
