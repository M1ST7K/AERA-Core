import { createHmac, timingSafeEqual } from 'node:crypto'

export type TelegramWebAppUser = {
  id: number
  is_bot?: boolean
  first_name: string
  last_name?: string
  username?: string
  language_code?: string
  is_premium?: boolean
}

export class TelegramAuthError extends Error {
  constructor(readonly code: 'INVALID_INIT_DATA' | 'EXPIRED_INIT_DATA') {
    super(code)
    this.name = 'TelegramAuthError'
  }
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

/**
 * Validates Telegram Mini App initData exactly as documented by Telegram:
 * secret = HMAC_SHA256("WebAppData", bot_token), then HMAC the sorted data-check-string.
 * The browser-provided user JSON is trusted only after this verification succeeds.
 */
export function validateTelegramInitData(
  raw: string,
  botToken: string,
  options: { now?: Date; maxAgeSeconds?: number } = {},
): { user: TelegramWebAppUser; authDate: number; queryId: string | null } {
  if (!raw || raw.length > 16_384) throw new TelegramAuthError('INVALID_INIT_DATA')
  const params = new URLSearchParams(raw)
  const providedHash = params.get('hash')
  if (!providedHash) throw new TelegramAuthError('INVALID_INIT_DATA')

  const dataCheckString = [...params.entries()]
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = createHmac('sha256', secret).update(dataCheckString).digest('hex')
  if (!constantTimeHexEqual(providedHash, expected))
    throw new TelegramAuthError('INVALID_INIT_DATA')

  const authDate = Number(params.get('auth_date'))
  if (!Number.isSafeInteger(authDate) || authDate <= 0)
    throw new TelegramAuthError('INVALID_INIT_DATA')
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000)
  const maxAge = options.maxAgeSeconds ?? 6 * 60 * 60
  if (authDate > nowSeconds + 60 || nowSeconds - authDate > maxAge)
    throw new TelegramAuthError('EXPIRED_INIT_DATA')

  let user: TelegramWebAppUser
  try {
    user = JSON.parse(params.get('user') ?? '') as TelegramWebAppUser
  } catch {
    throw new TelegramAuthError('INVALID_INIT_DATA')
  }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || typeof user.first_name !== 'string')
    throw new TelegramAuthError('INVALID_INIT_DATA')

  return { user, authDate, queryId: params.get('query_id') }
}
