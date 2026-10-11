import { describe, expect, it } from 'vitest'
import { loadYooKassaConfig } from './yookassa-config'

describe('YooKassa production config', () => {
  it('stays disabled when no YooKassa variables exist', () => {
    expect(loadYooKassaConfig({})).toBeUndefined()
  })

  it('loads a complete server-only Basic Auth configuration', () => {
    expect(
      loadYooKassaConfig({
        AERA_YOOKASSA_SHOP_ID: '123456',
        AERA_YOOKASSA_SECRET_KEY: 'live_secret',
        AERA_YOOKASSA_RETURN_URL: 'https://aera-platform.ru/billing/return',
      }),
    ).toEqual({
      shopId: '123456',
      secretKey: 'live_secret',
      returnUrl: 'https://aera-platform.ru/billing/return',
    })
  })

  it('fails closed for partial configuration', () => {
    expect(() =>
      loadYooKassaConfig({
        AERA_YOOKASSA_SHOP_ID: '123456',
        AERA_YOOKASSA_RETURN_URL: 'https://aera-platform.ru/billing/return',
      }),
    ).toThrow('AERA_YOOKASSA_SECRET_KEY is required')
  })

  it('requires a safe HTTPS return URL and rejects header-breaking credentials', () => {
    expect(() =>
      loadYooKassaConfig({
        AERA_YOOKASSA_SHOP_ID: '123456',
        AERA_YOOKASSA_SECRET_KEY: 'secret',
        AERA_YOOKASSA_RETURN_URL: 'http://aera-platform.ru/billing/return',
      }),
    ).toThrow(/HTTPS/)

    expect(() =>
      loadYooKassaConfig({
        AERA_YOOKASSA_SHOP_ID: '123456\nAuthorization: evil',
        AERA_YOOKASSA_SECRET_KEY: 'secret',
        AERA_YOOKASSA_RETURN_URL: 'https://aera-platform.ru/billing/return',
      }),
    ).toThrow(/invalid characters/)
  })
})
