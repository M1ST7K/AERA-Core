import type { MoneyUnit } from '@aera/domain'

/**
 * Complete current ISO 4217 List One minor-unit table.
 * Source: SIX (ISO 4217 Maintenance Agency), downloaded 2026-09-24.
 * null means the standard declares the minor unit N.A.
 */
const MINOR_UNITS: Readonly<Record<string, 0 | 2 | 3 | 4 | null>> = {
  AED: 2,
  AFN: 2,
  ALL: 2,
  AMD: 2,
  AOA: 2,
  ARS: 2,
  AUD: 2,
  AWG: 2,
  AZN: 2,
  BAM: 2,
  BBD: 2,
  BDT: 2,
  BHD: 3,
  BIF: 0,
  BMD: 2,
  BND: 2,
  BOB: 2,
  BOV: 2,
  BRL: 2,
  BSD: 2,
  BTN: 2,
  BWP: 2,
  BYN: 2,
  BZD: 2,
  CAD: 2,
  CDF: 2,
  CHE: 2,
  CHF: 2,
  CHW: 2,
  CLF: 4,
  CLP: 0,
  CNY: 2,
  COP: 2,
  COU: 2,
  CRC: 2,
  CUP: 2,
  CVE: 2,
  CZK: 2,
  DJF: 0,
  DKK: 2,
  DOP: 2,
  DZD: 2,
  EGP: 2,
  ERN: 2,
  ETB: 2,
  EUR: 2,
  FJD: 2,
  FKP: 2,
  GBP: 2,
  GEL: 2,
  GHS: 2,
  GIP: 2,
  GMD: 2,
  GNF: 0,
  GTQ: 2,
  GYD: 2,
  HKD: 2,
  HNL: 2,
  HTG: 2,
  HUF: 2,
  IDR: 2,
  ILS: 2,
  INR: 2,
  IQD: 3,
  IRR: 2,
  ISK: 0,
  JMD: 2,
  JOD: 3,
  JPY: 0,
  KES: 2,
  KGS: 2,
  KHR: 2,
  KMF: 0,
  KPW: 2,
  KRW: 0,
  KWD: 3,
  KYD: 2,
  KZT: 2,
  LAK: 2,
  LBP: 2,
  LKR: 2,
  LRD: 2,
  LSL: 2,
  LYD: 3,
  MAD: 2,
  MDL: 2,
  MGA: 2,
  MKD: 2,
  MMK: 2,
  MNT: 2,
  MOP: 2,
  MRU: 2,
  MUR: 2,
  MVR: 2,
  MWK: 2,
  MXN: 2,
  MXV: 2,
  MYR: 2,
  MZN: 2,
  NAD: 2,
  NGN: 2,
  NIO: 2,
  NOK: 2,
  NPR: 2,
  NZD: 2,
  OMR: 3,
  PAB: 2,
  PEN: 2,
  PGK: 2,
  PHP: 2,
  PKR: 2,
  PLN: 2,
  PYG: 0,
  QAR: 2,
  RON: 2,
  RSD: 2,
  RUB: 2,
  RWF: 0,
  SAR: 2,
  SBD: 2,
  SCR: 2,
  SDG: 2,
  SEK: 2,
  SGD: 2,
  SHP: 2,
  SLE: 2,
  SOS: 2,
  SRD: 2,
  SSP: 2,
  STN: 2,
  SVC: 2,
  SYP: 2,
  SZL: 2,
  THB: 2,
  TJS: 2,
  TMT: 2,
  TND: 3,
  TOP: 2,
  TRY: 2,
  TTD: 2,
  TWD: 2,
  TZS: 2,
  UAH: 2,
  UGX: 0,
  USD: 2,
  USN: 2,
  UYI: 0,
  UYU: 2,
  UYW: 4,
  UZS: 2,
  VED: 2,
  VES: 2,
  VND: 0,
  VUV: 0,
  WST: 2,
  XAD: 2,
  XAF: 0,
  XAG: null,
  XAU: null,
  XBA: null,
  XBB: null,
  XBC: null,
  XBD: null,
  XCD: 2,
  XCG: 2,
  XDR: null,
  XOF: 0,
  XPD: null,
  XPF: 0,
  XPT: null,
  XSU: null,
  XTS: null,
  XUA: null,
  XXX: null,
  YER: 2,
  ZAR: 2,
  ZMW: 2,
  ZWG: 2,
}

export function currencyExponent(currency: string): number | undefined {
  const code = currency.toUpperCase()
  if (!Object.hasOwn(MINOR_UNITS, code)) return undefined
  return MINOR_UNITS[code] ?? undefined
}

export function normalizeCurrency(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const code = value.trim().toUpperCase()
  return Object.hasOwn(MINOR_UNITS, code) ? code : undefined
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
  if (unit === 'micro') {
    // Millionths of the major unit: shift the decimal point six places, then read as major.
    const negative = text.startsWith('-')
    const [whole, fraction = ''] = text.replace('-', '').split(/[.,]/)
    if (fraction.replace(/0+$/, '').length > 0) return undefined
    const digits = whole!.replace(/^0+(?=\d)/, '').padStart(7, '0')
    text = `${negative ? '-' : ''}${digits.slice(0, -6)}.${digits.slice(-6)}`
    unit = 'major'
  }
  const exponent = currencyExponent(currency)
  if (exponent === undefined) return undefined
  const negative = text.startsWith('-')
  const [whole, fraction = ''] = text.replace('-', '').split(/[.,]/)
  if (unit === 'minor') {
    if (fraction.replace(/0+$/, '').length > 0) return undefined
    const minor = Number(whole)
    return Number.isSafeInteger(minor) ? (negative ? -minor : minor) : undefined
  }
  const padded = fraction.padEnd(exponent + 1, '0')
  let minor = Number(whole) * 10 ** exponent + Number(padded.slice(0, exponent) || '0')
  if (Number(padded[exponent] ?? '0') >= 5) minor += 1
  if (!Number.isSafeInteger(minor)) return undefined
  return negative ? -minor : minor
}
