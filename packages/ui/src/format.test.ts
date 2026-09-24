import { describe, expect, it } from 'vitest'
import { createTranslator, formatChange, formatMetricValue, formatMoneyMinor } from './format'
import { ru } from './i18n/ru'

describe('ui formatting', () => {
  it('renders unknown values as a dash, never as zero', () => {
    expect(formatMoneyMinor(null, 'RUB')).toBe('—')
    expect(formatMetricValue({ unit: 'ratio', value: null }, 'RUB')).toBe('—')
    expect(formatMetricValue({ unit: 'count', value: null }, 'RUB')).toBe('—')
    expect(formatMetricValue({ unit: 'count', value: 0 }, 'RUB')).toBe('0')
  })

  it('formats money from minor units', () => {
    expect(formatMoneyMinor(138_370_000, 'RUB').replace(/\s/g, ' ')).toBe('1 383 700 ₽')
  })

  it('formats signed changes', () => {
    expect(formatChange(0.125)).toMatch(/^\+12,5/)
    expect(formatChange(-0.1)).toMatch(/^−10/)
    expect(formatChange(null)).toBeNull()
  })

  it('interpolates messages and falls back to the key', () => {
    const t = createTranslator(ru)
    expect(t('insight.revenueDrop', { percent: 12 })).toBe('Оплаченная выручка снизилась на 12%')
    expect(t('missing.key')).toBe('missing.key')
    expect(t('metric.customers')).toBe('Клиенты')
    expect(t('wizard.type.rest')).toContain('REST')
    expect(t('auth.reason.revoked')).toBeTruthy()
    expect(t('sync.succeeded')).toBeTruthy()
    expect(t('errors.auth.INVALID_CREDENTIALS')).toBeTruthy()
  })
})
