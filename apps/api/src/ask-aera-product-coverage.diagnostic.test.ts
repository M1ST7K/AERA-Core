import { describe, expect, it } from 'vitest'
import { productSalesCoverageDiagnostic } from './ask-aera-product-coverage'

describe('ASK MoySklad coverage diagnosis', () => {
  it('names missing consent instead of claiming that waiting will fix a permission error', () => {
    const answer = productSalesCoverageDiagnostic('OWNER_ARCHIVE_CONSENT_MISSING', 'ru')
    expect(answer).toContain('Нет действующего согласия')
    expect(answer).not.toContain('дождаться')
    expect(answer).not.toContain('ТОП')
  })

  it('shows bounded archive progress without claiming provider reconciliation', () => {
    const answer = productSalesCoverageDiagnostic(
      'RETAIL_POSITIONS_NOT_FULLY_IMPORTED', 'ru',
      [{ documentsScheduled: 14, documentsPending: 3, storedPositionRows: 30 }],
    )
    expect(answer).toContain('30')
    expect(answer).toContain('3')
    expect(answer).toContain('не проверка полноты')
  })

  it('preserves missing collection names for an owner-consented metadata report', () => {
    const answer = productSalesCoverageDiagnostic('ARCHIVE_COLLECTIONS_NOT_GRANTED', 'ru',
      [], ['retaildemand', 'retailsalesreturn'])
    expect(answer).toContain('retaildemand')
    expect(answer).toContain('retailsalesreturn')
    expect(answer).not.toContain('Готово')
  })

  it('does not give a fabricated winner when the reader or reconciliation is absent', () => {
    expect(productSalesCoverageDiagnostic('ARCHIVE_POSITION_COVERAGE_READER_UNAVAILABLE', 'ru'))
      .toContain('не включена на сервере')
    expect(productSalesCoverageDiagnostic('PRODUCT_SALES_RECONCILIATION_NOT_VERIFIED', 'ru'))
      .toContain('не сверены')
  })
})
