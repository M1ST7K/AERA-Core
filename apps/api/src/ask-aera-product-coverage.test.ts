import { parseRestConfig } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { isConnectedMoysklad, isProductSalesRankingQuestion, unverifiedProductSalesMessage } from './ask-aera-product-coverage'

function connection(template = 'moysklad', health = 'healthy', providerKey = 'rest-api'): Connection {
  const parsed = parseRestConfig({
    baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
    template, auth: { kind: 'bearer' },
    resources: [{ key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' }],
  })
  if (!parsed.ok) throw new Error('invalid test fixture')
  return { id: 'conn_a', workspaceId: 'ws_a',
    displayName: 'User-supplied name',
    providerKey, config: parsed.value, health: { status: health },
  } as unknown as Connection
}

describe('ASK AERA deterministic product coverage', () => {
  it.each([
    'Какие товары продаются лучше всего?',
    'Какие товары продаются больше других за 30 дней?',
    'Какой самый продаваемый товар?',
    'Покажи топ товаров по продажам',
    'Самые популярные товары',
    'What are my top selling products?',
    'Show me the best-selling items',
  ])('intercepts a product leaderboard instead of deal metrics: %s', (q) => {
    expect(isProductSalesRankingQuestion(q)).toBe(true)
  })

  it.each([
    'Сколько сделок за 30 дней?',
    'Какая выручка за 30 дней?',
    'Что такое товар?',
    'Какие источники подключены?',
    'Расскажи про МойСклад',
  ])('never consumes an unrelated business question: %s', (q) => {
    expect(isProductSalesRankingQuestion(q)).toBe(false)
  })

  it('does not trust the display name or a non-MoySklad provider', () => {
    expect(isConnectedMoysklad(connection())).toBe(true)
    expect(isConnectedMoysklad(connection('generic'))).toBe(false)
    expect(isConnectedMoysklad(connection('moysklad', 'disconnected'))).toBe(false)
    expect(isConnectedMoysklad(connection('moysklad', 'healthy', 'crm'))).toBe(false)
  })

  it('does not invent SKUs, figures or suggest reconnecting an already connected provider', () => {
    const ru = unverifiedProductSalesMessage(true, 'ru')
    const en = unverifiedProductSalesMessage(true, 'en')
    expect(ru).toContain('МойСклад уже подключён')
    expect(ru).toContain('Переподключать МойСклад не нужно')
    expect(en).toContain('MoySklad is connected')
    expect(ru).not.toMatch(/938.?091|4.?719|топ-5 клиентов/)
    expect(en).not.toMatch(/938.?091|4.?719/)
  })
})
