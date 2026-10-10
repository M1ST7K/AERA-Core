import { describe, expect, it } from 'vitest'
import { appConfigFromEnv, DEFAULT_APP_CONFIG } from './app-config-settings'

describe('Desktop app config settings', () => {
  it('uses the current release defaults', () => {
    expect(appConfigFromEnv({})).toEqual(DEFAULT_APP_CONFIG)
  })

  it('accepts explicit minimum/latest versions and maintenance mode', () => {
    expect(
      appConfigFromEnv({
        AERA_DESKTOP_MIN_VERSION: '0.1.0',
        AERA_DESKTOP_LATEST_VERSION: '0.3.2',
        AERA_MAINTENANCE: 'true',
      }),
    ).toEqual({
      minimumDesktopVersion: '0.1.0',
      latestDesktopVersion: '0.3.2',
      maintenance: true,
    })
  })

  it.each(['1', 'true'])(`treats %s as enabled maintenance`, (value) => {
    expect(appConfigFromEnv({ AERA_MAINTENANCE: value }).maintenance).toBe(true)
  })

  it.each(['0', 'false'])(`treats %s as disabled maintenance`, (value) => {
    expect(appConfigFromEnv({ AERA_MAINTENANCE: value }).maintenance).toBe(false)
  })

  it.each(['1', '1.2', '01.2.3', '1.02.3', 'v1.2.3', '1.2.3-beta']) (
    'rejects non-canonical Desktop version %s',
    (value) => {
      expect(() => appConfigFromEnv({ AERA_DESKTOP_MIN_VERSION: value })).toThrow(
        /strict MAJOR\.MINOR\.PATCH/,
      )
    },
  )

  it('rejects a minimum version newer than latest', () => {
    expect(() =>
      appConfigFromEnv({
        AERA_DESKTOP_MIN_VERSION: '2.0.0',
        AERA_DESKTOP_LATEST_VERSION: '1.9.9',
      }),
    ).toThrow(/must not exceed/)
  })

  it('rejects ambiguous maintenance values', () => {
    expect(() => appConfigFromEnv({ AERA_MAINTENANCE: 'yes' })).toThrow(/true\/false/)
  })
})
