import { describe, expect, it } from 'vitest'
import { mentionPlainText, parseMentions, MENTION_LIMIT } from './note-mentions'

describe('note mentions', () => {
  it('reads each mentioned colleague once', () => {
    const body = '@[Анна](user:usr_a) и @[Иван Петров](user:usr_b), посмотрите. @[Анна](user:usr_a)'
    expect(parseMentions(body)).toEqual(['usr_a', 'usr_b'])
  })

  it('ignores look-alikes that are not mention tokens', () => {
    expect(parseMentions('пишите на anna@example.com или @Анна')).toEqual([])
    expect(parseMentions('@[Анна](user:../../etc)')).toEqual([])
  })

  it('caps the number of people one note can reach', () => {
    const body = Array.from({ length: 40 }, (_, i) => `@[U${i}](user:u${i})`).join(' ')
    expect(parseMentions(body)).toHaveLength(MENTION_LIMIT)
  })

  it('shows mentions as plain @names in notices', () => {
    expect(mentionPlainText('@[Иван Петров](user:usr_b) позвони')).toBe('@Иван Петров позвони')
  })
})
