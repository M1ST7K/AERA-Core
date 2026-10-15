import { describe, expect, it } from 'vitest'
import { googleAnalyticsMessagesEn, googleAnalyticsMessagesRu } from './google-analytics'

describe('Google Analytics i18n', () => {
  it('keeps Russian and English key sets identical', () => {
    expect(Object.keys(googleAnalyticsMessagesEn).sort()).toEqual(
      Object.keys(googleAnalyticsMessagesRu).sort(),
    )
  })
})
