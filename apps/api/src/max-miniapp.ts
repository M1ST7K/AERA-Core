/**
 * The AERA cabinet opened as a MAX mini app. MAX signs the launch data (`WebAppData`) with the
 * bot token exactly like Telegram: secret = HMAC_SHA256(key "WebAppData", bot token), then
 * hash = hex(HMAC_SHA256(secret, sorted "key=value" lines)). See dev.max.ru/docs/webapps/validation.
 *
 * Only an already verified MAX binding signs in without a password; a user who signs in inside
 * MAX with the password can link the MAX account from the signed launch data.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { MaxLanguage } from '@aera/db'
import type { ApiApp } from './app'
import { bearer } from './http'
import type { MaxRouteDeps } from './max'

/** Launch data older than this is not accepted at all. */
const INIT_MAX_AGE_SECONDS = 6 * 60 * 60
/** Signing in without a password needs launch data from the last hour. */
const SESSION_INIT_MAX_AGE_SECONDS = 60 * 60

export type MaxInitUser = {
  id: number
  first_name?: string
  last_name?: string
  username?: string
  language_code?: string
}

export type ValidatedMaxInit = {
  user: MaxInitUser
  chat: { id: string; type: string } | null
  authDate: number
}

function safeEqualHex(expectedHex: string, actualHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex) || !/^[a-f0-9]{64}$/i.test(actualHex)) return false
  const expected = Buffer.from(expectedHex.toLowerCase(), 'hex')
  const actual = Buffer.from(actualHex.toLowerCase(), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function parse(initData: string): URLSearchParams {
  const params = new URLSearchParams(initData)
  if (params.has('hash')) return params
  // The MAX bridge sometimes hands the value over still URL-encoded once more.
  try {
    return new URLSearchParams(decodeURIComponent(initData))
  } catch {
    return params
  }
}

export function validateMaxInitData(
  initData: string,
  botToken: string,
  now = new Date(),
): ValidatedMaxInit {
  if (!initData || initData.length > 8192) throw new Error('MAX_INIT_INVALID')
  const params = parse(initData)
  const hash = params.get('hash')
  if (!hash) throw new Error('MAX_INIT_INVALID')
  const keys = new Set<string>()
  const pairs: string[] = []
  for (const [key, value] of params.entries()) {
    if (keys.has(key)) throw new Error('MAX_INIT_INVALID')
    keys.add(key)
    if (key !== 'hash') pairs.push(`${key}=${value}`)
  }
  pairs.sort()
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const calculated = createHmac('sha256', secret).update(pairs.join('\n')).digest('hex')
  if (!safeEqualHex(hash, calculated)) throw new Error('MAX_INIT_INVALID')

  const authDate = Number(params.get('auth_date'))
  if (!Number.isInteger(authDate) || authDate <= 0) throw new Error('MAX_INIT_INVALID')
  // MAX documents auth_date in seconds; accept milliseconds too rather than reject every launch.
  const authSeconds = authDate > 10_000_000_000 ? Math.floor(authDate / 1000) : authDate
  const age = Math.floor(now.getTime() / 1000) - authSeconds
  if (age < -60 || age > INIT_MAX_AGE_SECONDS) throw new Error('MAX_INIT_EXPIRED')

  let user: MaxInitUser
  let chat: ValidatedMaxInit['chat'] = null
  try {
    user = JSON.parse(params.get('user') ?? '') as MaxInitUser
    const rawChat = params.get('chat')
    if (rawChat) {
      const parsed = JSON.parse(rawChat) as { id?: unknown; type?: unknown }
      const id =
        typeof parsed.id === 'number' && Number.isSafeInteger(parsed.id)
          ? String(parsed.id)
          : typeof parsed.id === 'string' && /^-?\d{1,20}$/.test(parsed.id)
            ? parsed.id
            : null
      if (id && typeof parsed.type === 'string') chat = { id, type: parsed.type.toUpperCase() }
    }
  } catch {
    throw new Error('MAX_INIT_INVALID')
  }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw new Error('MAX_INIT_INVALID')
  return { user, chat, authDate: authSeconds }
}

function language(code: unknown): MaxLanguage {
  return typeof code === 'string' && code.toLowerCase().startsWith('en') ? 'en' : 'ru'
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.slice(0, max) : null
}

export function registerMaxMiniAppRoutes(app: ApiApp, deps: MaxRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const init = (header: string | undefined) => {
    if (!deps.config) throw new Error('MAX_NOT_CONFIGURED')
    return validateMaxInitData(header ?? '', deps.config.botToken, now())
  }
  const activeWorkspaces = async (userId: string) =>
    (await deps.tenants.listMemberships(userId)).filter((item) => item.status === 'active')

  /**
   * Signed launch data of an already linked MAX account is traded for a regular cabinet session.
   * The account was linked by a signed-in user (deep link or the cabinet inside MAX).
   */
  app.post('/max/api/session', async (c) => {
    if (!deps.config) return c.json({ error: 'MAX_NOT_CONFIGURED' }, 404)
    try {
      const launch = init(c.req.header('x-max-init-data'))
      if (now().getTime() / 1000 - launch.authDate > SESSION_INIT_MAX_AGE_SECONDS)
        return c.json({ error: 'MAX_INIT_EXPIRED' }, 401)
      const account = await deps.store.getAccount(String(launch.user.id))
      if (!account || account.stoppedAt) return c.json({ error: 'MAX_NOT_LINKED' }, 404)
      if ((await activeWorkspaces(account.userId)).length === 0)
        return c.json({ error: 'MAX_NOT_LINKED' }, 404)
      const user = await deps.auth.store.getUser(account.userId)
      if (!user) return c.json({ error: 'MAX_NOT_LINKED' }, 404)
      const session = await deps.auth.issueSession(user.id, 'max-cabinet')
      return c.json({
        accessToken: session.accessToken,
        accessExpiresAt: session.accessExpiresAt,
        refreshToken: session.refreshToken,
        refreshExpiresAt: session.refreshExpiresAt,
        user: { id: user.id, email: user.email, displayName: user.displayName },
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'MAX_ERROR' }, 401)
    }
  })

  /**
   * A user signed in to the cabinet inside MAX links this MAX account, so the bot can send them
   * summaries. The bot can only write to a private dialog, so the launch must come from one.
   */
  app.post('/max/api/link-session', async (c) => {
    if (!deps.config) return c.json({ error: 'MAX_NOT_CONFIGURED' }, 404)
    try {
      const launch = init(c.req.header('x-max-init-data'))
      const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
      const maxUserId = String(launch.user.id)
      const current = await deps.store.getAccount(maxUserId)
      if (current?.userId === userId && !current.stoppedAt)
        return c.json({ ok: true, linked: 'existing' })
      if (current && current.userId !== userId)
        return c.json({ error: 'MAX_ACCOUNT_ALREADY_LINKED' }, 409)
      if (deps.isFrozen) {
        const memberships = await activeWorkspaces(userId)
        if (memberships[0] && (await deps.isFrozen(memberships[0].workspaceId)))
          return c.json({ error: 'PRODUCT_ACCESS_READ_ONLY' }, 403)
      }
      const chat = launch.chat
      // Without the private dialog the bot has nowhere to write; the cabinet keeps its deep link.
      if (!chat || chat.type !== 'DIALOG' || !/^[1-9]\d{0,19}$/.test(chat.id))
        return c.json({ error: 'MAX_DIALOG_REQUIRED' }, 409)
      const membership = (await activeWorkspaces(userId))[0]
      if (!membership) return c.json({ error: 'WORKSPACE_NOT_FOUND' }, 404)
      const at = now().toISOString()
      const result = await deps.store.linkAccount({
        maxUserId,
        workspaceId: membership.workspaceId,
        userId,
        chatId: chat.id,
        username: text(launch.user.username, 100),
        firstName: text(launch.user.first_name, 200),
        lastName: text(launch.user.last_name, 200),
        language: language(launch.user.language_code),
        notificationsEnabled: current?.notificationsEnabled ?? true,
        digestEnabled: current?.digestEnabled ?? true,
        criticalAlertsEnabled: current?.criticalAlertsEnabled ?? true,
        dataAlertIntervalMinutes: current?.dataAlertIntervalMinutes ?? 10,
        lastDataAlertAt: current?.lastDataAlertAt ?? null,
        lastAlertFingerprint: current?.lastAlertFingerprint ?? null,
        lastDigestDate: current?.lastDigestDate ?? null,
        linkedAt: current?.linkedAt ?? at,
        lastSeenAt: at,
        stoppedAt: null,
      })
      if (result !== 'linked') return c.json({ error: 'MAX_ACCOUNT_ALREADY_LINKED' }, 409)
      return c.json({ ok: true, linked: 'new' })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'MAX_ERROR' }, 401)
    }
  })
}
