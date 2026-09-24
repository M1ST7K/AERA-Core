import type { MoneyUnit } from '@aera/domain'

/** ISO 4217 minor-unit exponents that differ from 2. */
const EXPONENTS: Record<string, number> = {
  BHD: 3,
  CLP: 0,
  IQD: 3,
  ISK: 0,
  JOD: 3,
  JPY: 0,
  KRW: 0,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  PYG: 0,
  TND: 3,
  UGX: 0,
  VND: 0,
  XAF: 0,
  XOF: 0,
}

export function currencyExponent(currency: string): number {
  return EXPONENTS[currency] ?? 2
}

export function normalizeCurrency(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const code = value.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(code) ? code : undefined
}

const DECIMAL = /^-?\d{1,15}(?:[.,]\d{1,6})?$/

/**
 * Converts a provider amount to integer minor units without floating-point drift:
 * `"1234.5"` RUB (major) → 123450. Returns undefined for anything that is not a plain number.
 */
export function toMinorUnits(
  value: unknown,
  unit: MoneyUnit,
  currency: string,
): number | undefined {
  let text: string
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    text = unit === 'minor' ? String(value) : value.toFixed(6)
  } else if (typeof value === 'string') {
    text = value.trim().replace(/\s/g, '')
  } else return undefined
  if (!DECIMAL.test(text)) return undefined
  const negative = text.startsWith('-')
  const [whole, fraction = ''] = text.replace('-', '').split(/[.,]/)
  if (unit === 'minor') {
    if (fraction.replace(/0+$/, '').length > 0) return undefined
    const minor = Number(whole)
    return Number.isSafeInteger(minor) ? (negative ? -minor : minor) : undefined
  }
  const exponent = currencyExponent(currency)
  const padded = fraction.padEnd(exponent + 1, '0')
  let minor = Number(whole) * 10 ** exponent + Number(padded.slice(0, exponent) || '0')
  if (Number(padded[exponent] ?? '0') >= 5) minor += 1
  if (!Number.isSafeInteger(minor)) return undefined
  return negative ? -minor : minor
}
