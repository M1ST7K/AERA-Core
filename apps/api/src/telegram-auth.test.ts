import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TelegramAuthError, validateTelegramInitData } from './telegram-auth'

const TOKEN = '1234567890:abcdefghijklmnopqrstuvwxyzABCDEFGH'
const NOW = new Date('2026-10-08T12:00:00.000Z')

function signedInitData(authDate = Math.floor(NOW.getTime() / 1000)) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'AAExampleQuery',
    user: JSON.stringify({ id: 42424242, first_name: 'Max', username: 'max_aera' }),
  })
  const check = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest()
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'))
  return params.toString()
}

describe('Telegram Mini App initData', () => {
  it('accepts authentic data and returns the verified user', () => {
    const result = validateTelegramInitData(signedInitData(), TOKEN, { now: NOW })
    expect(result.user.id).toBe(42424242)
    expect(result.user.username).toBe('max_aera')
  })

  it('rejects tampered user data', () => {
    const raw = signedInitData().replace('max_aera', 'attacker')
    expect(() => validateTelegramInitData(raw, TOKEN, { now: NOW })).toThrow(TelegramAuthError)
  })

  it('rejects expired data even with a valid signature', () => {
    const old = Math.floor(NOW.getTime() / 1000) - 7 * 60 * 60
    expect(() => validateTelegramInitData(signedInitData(old), TOKEN, { now: NOW })).toThrow(
      'EXPIRED_INIT_DATA',
    )
  })
})
