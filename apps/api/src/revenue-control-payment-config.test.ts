import { describe, expect, it } from 'vitest'
import { loadRevenueControlPaymentProviderConfig } from './revenue-control-payment-config'

describe('Revenue Control payment provider config', () => {
  it('fails closed with no explicit provider enable flags', () => {
    expect(loadRevenueControlPaymentProviderConfig({})).toEqual({})
    expect(
      loadRevenueControlPaymentProviderConfig({
        AERA_TBANK_TERMINAL_KEY: 'staged-terminal',
        AERA_TBANK_PASSWORD: 'staged-secret',
        AERA_CLOUDPAYMENTS_PUBLIC_ID: 'staged-public',
        AERA_CLOUDPAYMENTS_API_SECRET: 'staged-secret',
      }),
    ).toEqual({})
  })

  it('requires complete T-Bank config when explicitly enabled', () => {
    expect(() =>
      loadRevenueControlPaymentProviderConfig({ AERA_TBANK_CHECKOUT_ENABLED: 'true' }),
    ).toThrow(/AERA_TBANK_TERMINAL_KEY/)

    expect(
      loadRevenueControlPaymentProviderConfig({
        AERA_TBANK_CHECKOUT_ENABLED: 'true',
        AERA_TBANK_TERMINAL_KEY: 'terminal',
        AERA_TBANK_PASSWORD: 'password',
        AERA_TBANK_NOTIFICATION_URL: 'https://api.aera.test/v1/billing/tbank/webhook',
        AERA_TBANK_SUCCESS_URL: 'https://aera.test/billing/success',
        AERA_TBANK_FAIL_URL: 'https://aera.test/billing/fail',
      }),
    ).toEqual({
      tbank: {
        terminalKey: 'terminal',
        password: 'password',
        notificationUrl: 'https://api.aera.test/v1/billing/tbank/webhook',
        successUrl: 'https://aera.test/billing/success',
        failUrl: 'https://aera.test/billing/fail',
      },
    })
  })

  it('requires complete CloudPayments config when explicitly enabled', () => {
    expect(() =>
      loadRevenueControlPaymentProviderConfig({ AERA_CLOUDPAYMENTS_CHECKOUT_ENABLED: 'true' }),
    ).toThrow(/AERA_CLOUDPAYMENTS_PUBLIC_ID/)

    expect(
      loadRevenueControlPaymentProviderConfig({
        AERA_CLOUDPAYMENTS_CHECKOUT_ENABLED: 'true',
        AERA_CLOUDPAYMENTS_PUBLIC_ID: 'public-id',
        AERA_CLOUDPAYMENTS_API_SECRET: 'api-secret',
        AERA_CLOUDPAYMENTS_SUCCESS_URL: 'https://aera.test/billing/success',
        AERA_CLOUDPAYMENTS_FAIL_URL: 'https://aera.test/billing/fail',
      }),
    ).toEqual({
      cloudPayments: {
        publicId: 'public-id',
        apiSecret: 'api-secret',
        successUrl: 'https://aera.test/billing/success',
        failUrl: 'https://aera.test/billing/fail',
      },
    })
  })

  it('rejects ambiguous flags and control characters instead of guessing', () => {
    expect(() =>
      loadRevenueControlPaymentProviderConfig({ AERA_TBANK_CHECKOUT_ENABLED: '1' }),
    ).toThrow(/true.*false/i)
    expect(() =>
      loadRevenueControlPaymentProviderConfig({
        AERA_TBANK_CHECKOUT_ENABLED: 'true',
        AERA_TBANK_TERMINAL_KEY: 'terminal\npoison',
        AERA_TBANK_PASSWORD: 'password',
        AERA_TBANK_NOTIFICATION_URL: 'https://api.aera.test/v1/billing/tbank/webhook',
      }),
    ).toThrow(/control characters/)
  })

  it('can enable both markets independently in one production process', () => {
    const config = loadRevenueControlPaymentProviderConfig({
      AERA_TBANK_CHECKOUT_ENABLED: 'true',
      AERA_TBANK_TERMINAL_KEY: 'terminal',
      AERA_TBANK_PASSWORD: 'password',
      AERA_TBANK_NOTIFICATION_URL: 'https://api.aera.test/v1/billing/tbank/webhook',
      AERA_CLOUDPAYMENTS_CHECKOUT_ENABLED: 'true',
      AERA_CLOUDPAYMENTS_PUBLIC_ID: 'public-id',
      AERA_CLOUDPAYMENTS_API_SECRET: 'api-secret',
    })
    expect(config.tbank).toBeDefined()
    expect(config.cloudPayments).toBeDefined()
  })

  it('adds T-Bank receipts only with an explicit, valid tax system and VAT', () => {
    const base = {
      AERA_TBANK_CHECKOUT_ENABLED: 'true',
      AERA_TBANK_TERMINAL_KEY: 'terminal',
      AERA_TBANK_PASSWORD: 'password',
      AERA_TBANK_NOTIFICATION_URL: 'https://api.aera.test/v1/billing/tbank/webhook',
    }
    expect(loadRevenueControlPaymentProviderConfig(base).tbank?.receipt).toBeUndefined()
    expect(() =>
      loadRevenueControlPaymentProviderConfig({ ...base, AERA_TBANK_RECEIPTS_ENABLED: 'true' }),
    ).toThrow(/AERA_TBANK_RECEIPT_TAXATION/)
    expect(() =>
      loadRevenueControlPaymentProviderConfig({
        ...base,
        AERA_TBANK_RECEIPTS_ENABLED: 'true',
        AERA_TBANK_RECEIPT_TAXATION: 'usn',
        AERA_TBANK_RECEIPT_VAT: 'none',
      }),
    ).toThrow(/must be one of/)
    expect(
      loadRevenueControlPaymentProviderConfig({
        ...base,
        AERA_TBANK_RECEIPTS_ENABLED: 'true',
        AERA_TBANK_RECEIPT_TAXATION: 'usn_income',
        AERA_TBANK_RECEIPT_VAT: 'none',
      }).tbank?.receipt,
    ).toEqual({ taxation: 'usn_income', vat: 'none' })
  })

  it('requires complete Prodamus config when explicitly enabled', () => {
    expect(() =>
      loadRevenueControlPaymentProviderConfig({ AERA_PRODAMUS_CHECKOUT_ENABLED: 'true' }),
    ).toThrow(/AERA_PRODAMUS_FORM_URL/)
    expect(loadRevenueControlPaymentProviderConfig({ AERA_PRODAMUS_FORM_URL: 'x' })).toEqual({})
    expect(
      loadRevenueControlPaymentProviderConfig({
        AERA_PRODAMUS_CHECKOUT_ENABLED: 'true',
        AERA_PRODAMUS_FORM_URL: 'https://aera.payform.ru/',
        AERA_PRODAMUS_SECRET_KEY: 'secret',
        AERA_PRODAMUS_NOTIFICATION_URL: 'https://api.aera.test/v1/billing/prodamus/webhook',
        AERA_PRODAMUS_SUCCESS_URL: 'https://aera.test/account/billing?paid=1',
      }),
    ).toEqual({
      prodamus: {
        formUrl: 'https://aera.payform.ru/',
        secretKey: 'secret',
        notificationUrl: 'https://api.aera.test/v1/billing/prodamus/webhook',
        successUrl: 'https://aera.test/account/billing?paid=1',
      },
    })
  })
})
