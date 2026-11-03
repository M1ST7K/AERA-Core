import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SERVICE_TOPICS,
  maskContactPii,
  parseServiceTopics,
  topicFromModelJson,
  topicMatchingTags,
} from './service-topics'

describe('maskContactPii', () => {
  it('replaces emails and phone numbers and leaves the rest', () => {
    expect(
      maskContactPii('Пишет ivan@firma.ru и +7 (916) 123-45-67 про тариф, ещё 89161234567'),
    ).toBe('Пишет [email] и [phone] про тариф, ещё [phone]')
  })

  it('does not invent a phone from a ticket number', () => {
    expect(maskContactPii('Тикет 1002, сумма 1500')).toBe('Тикет 1002, сумма 1500')
  })
})

describe('parseServiceTopics', () => {
  it('accepts the default catalog and rejects invented or duplicate ids', () => {
    const parsed = parseServiceTopics([...DEFAULT_SERVICE_TOPICS])
    expect('topics' in parsed && parsed.topics).toHaveLength(DEFAULT_SERVICE_TOPICS.length)
    expect(parseServiceTopics([{ id: 'Plan', label: 'Тариф' }])).toEqual({
      field: 'topics.0.id',
      code: 'INVALID',
    })
    expect(
      parseServiceTopics([
        { id: 'plan', label: 'Тариф' },
        { id: 'plan', label: 'Ещё' },
      ]),
    ).toEqual({ field: 'topics.1.id', code: 'DUPLICATE' })
  })
})

describe('topicFromModelJson', () => {
  const catalog = DEFAULT_SERVICE_TOPICS

  it('picks a catalog id and ignores invented names', () => {
    expect(topicFromModelJson(catalog, { topicId: 'billing' })).toEqual({
      id: 'billing',
      label: 'Оплата',
    })
    expect(topicFromModelJson(catalog, { topicId: 'скидка' })).toBeNull()
    expect(topicFromModelJson(catalog, { topicId: 'none' })).toBeNull()
    expect(topicFromModelJson(catalog, { label: 'Оплата' })).toBeNull()
  })

  it('matches a single manual tag to the catalog and not a free-form list', () => {
    expect(topicMatchingTags(catalog, ['Тариф'])?.id).toBe('plan')
    expect(topicMatchingTags(catalog, ['тариф', 'срочно'])).toBeNull()
  })
})
