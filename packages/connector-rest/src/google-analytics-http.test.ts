import { describe, expect, it } from 'vitest'
import { normalizeProviderJson } from './http'

describe('Google Analytics Data API empty report normalization', () => {
  const url = new URL('https://analyticsdata.googleapis.com/v1beta/properties/5586645:runReport')

  it('treats a valid zero-row runReport without rows as an empty rows array', () => {
    expect(
      normalizeProviderJson(url, {
        dimensionHeaders: [{ name: 'transactionId' }, { name: 'date' }],
        metricHeaders: [{ name: 'purchaseRevenue', type: 'TYPE_CURRENCY' }],
        rowCount: 0,
        metadata: { currencyCode: 'EUR', timeZone: 'Europe/Amsterdam' },
        kind: 'analyticsData#runReport',
      }),
    ).toMatchObject({ rowCount: 0, rows: [] })
  })

  it('accepts an omitted default rowCount for an otherwise valid empty runReport', () => {
    expect(
      normalizeProviderJson(url, {
        dimensionHeaders: [{ name: 'transactionId' }],
        metricHeaders: [{ name: 'purchaseRevenue', type: 'TYPE_CURRENCY' }],
        kind: 'analyticsData#runReport',
      }),
    ).toMatchObject({ rows: [] })
  })

  it('does not normalize non-empty, malformed, or non-Google responses', () => {
    const inconsistent = { rowCount: 2, kind: 'analyticsData#runReport' }
    const wrongKind = { rowCount: 0, kind: 'somethingElse' }
    const otherUrl = new URL('https://example.com/v1beta/properties/5586645:runReport')

    expect(normalizeProviderJson(url, inconsistent)).toBe(inconsistent)
    expect(normalizeProviderJson(url, wrongKind)).toBe(wrongKind)
    expect(
      normalizeProviderJson(otherUrl, { rowCount: 0, kind: 'analyticsData#runReport' }),
    ).toEqual({
      rowCount: 0,
      kind: 'analyticsData#runReport',
    })
  })
})
