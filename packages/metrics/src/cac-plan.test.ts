import { describe, expect, it } from 'vitest'
import type { CacBreakdown, CacRow } from './cac'
import { compareCacPlans } from './cac-plan'

const row = (cac: number, availability: CacRow['availability'] = 'available'): CacRow => ({
  dimension: 'channel',
  key: 'yandex / cpc',
  connectionId: null,
  externalAccountId: null,
  channelKey: 'yandex / cpc',
  campaignId: null,
  label: 'Яндекс / cpc',
  spend: 120_000,
  acquired: 10,
  cac,
  availability,
  unavailableReason: null,
})

const breakdown = (rows: CacRow[]): CacBreakdown => ({
  formulaVersion: 1,
  period: { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' },
  spendCurrencyMismatch: false,
  rows,
})

describe('compareCacPlans', () => {
  it('signals only when the actual CAC is strictly above the configured threshold', () => {
    const atBoundary = compareCacPlans(breakdown([row(12_000)]), { 'yandex / cpc': 10_000 }, 20)
    const aboveBoundary = compareCacPlans(
      breakdown([row(12_010)]),
      { 'yandex / cpc': 10_000 },
      20,
    )

    expect(atBoundary[0]).toMatchObject({ status: 'ok', excessPercent: 20 })
    expect(aboveBoundary[0]).toMatchObject({ status: 'exceeded', excessPercent: 20.1 })
  })

  it('does not classify degraded CAC as a plan breach', () => {
    expect(
      compareCacPlans(breakdown([row(15_000, 'degraded')]), { 'yandex / cpc': 10_000 }, 20)[0],
    ).toMatchObject({ status: 'unavailable', unavailableReason: 'CAC_DEGRADED' })
  })

  it('matches plans by deterministic channel key rather than label', () => {
    expect(compareCacPlans(breakdown([row(13_000)]), { 'yandex / cpc': 10_000 }, 20)[0]).toMatchObject(
      { channelKey: 'yandex / cpc', actualMinor: 13_000, status: 'exceeded' },
    )
  })
})
