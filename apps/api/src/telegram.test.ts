import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { telegramMiniAppHtml } from './telegram-miniapp'
import { validateTelegramInitData } from './telegram'

const token = '123456:TEST_TOKEN_FOR_SIGNATURE_ONLY'
const now = new Date('2026-10-08T12:00:00.000Z')

function signedInit(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    auth_date: String(Math.floor(now.getTime() / 1000)),
    query_id: 'AAExample',
    user: JSON.stringify({ id: 123456789, first_name: 'Max', username: 'max' }),
    ...overrides,
  }
  const dataCheckString = Object.entries(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = createHmac('sha256', secret).update(dataCheckString).digest('hex')
  return new URLSearchParams({ ...values, hash }).toString()
}

describe('validateTelegramInitData', () => {
  it('accepts a fresh correctly signed Telegram payload', () => {
    const result = validateTelegramInitData(signedInit(), token, now)
    expect(result.user.id).toBe(123456789)
    expect(result.user.username).toBe('max')
    expect(result.queryId).toBe('AAExample')
  })

  it('rejects a tampered payload', () => {
    const payload = signedInit().replace('Max', 'Evil')
    expect(() => validateTelegramInitData(payload, token, now)).toThrow('TELEGRAM_INIT_INVALID')
  })

  it('rejects duplicate signed fields, malformed JSON and invalid Telegram user IDs', () => {
    const duplicate = new URLSearchParams(signedInit())
    duplicate.append('user', JSON.stringify({ id: 987, first_name: 'Another' }))
    expect(() => validateTelegramInitData(duplicate.toString(), token, now)).toThrow('TELEGRAM_INIT_INVALID')
    expect(() => validateTelegramInitData(signedInit({ user: '{invalid-json' }), token, now)).toThrow('TELEGRAM_INIT_INVALID')
    for (const id of [0, -123, 'not-a-number']) {
      const bad = signedInit({ user: JSON.stringify({ id, first_name: 'Max' }) })
      expect(() => validateTelegramInitData(bad, token, now)).toThrow('TELEGRAM_INIT_INVALID')
    }
  })

  it('rejects stale init data', () => {
    const old = String(Math.floor(now.getTime() / 1000) - 7 * 60 * 60)
    expect(() => validateTelegramInitData(signedInit({ auth_date: old }), token, now)).toThrow(
      'TELEGRAM_INIT_EXPIRED',
    )
  })
})

describe('telegramMiniAppHtml', () => {
  it('uses the server-owned integration capability for manual sync controls', () => {
    const html = telegramMiniAppHtml()
    expect(html).toContain('d.workspace.canManageIntegrations===true')
    expect(html).not.toContain("d.workspace.role!=='viewer'")
    expect(html).toContain('id="alertFrequency"')
    expect(html).toContain('dataAlertIntervalMinutes:minutes')
  })
})
