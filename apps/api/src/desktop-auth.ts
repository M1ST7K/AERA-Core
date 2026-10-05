import type { AuthSessionDto } from '@aera/contracts'
import {
  DesktopAuthorizationError,
  DesktopAuthorizationService,
  type AuthService,
} from '@aera/auth'
import type { Hono } from 'hono'
import { authRequestContext, jsonObject, stringField, type Env } from './http'
import { RateLimiter } from './rate-limit'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

function browserHeaders(headers: Headers): void {
  headers.set('cache-control', 'no-store, max-age=0')
  headers.set('pragma', 'no-cache')
  headers.set('referrer-policy', 'no-referrer')
  headers.set('x-frame-options', 'DENY')
  headers.set('x-content-type-options', 'nosniff')
  headers.set(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  )
}

function authorizationHtml(input: {
  codeChallenge: string
  redirectUri: string
  state: string
  error?: boolean
}): string {
  const error = input.error
    ? '<div class="error" role="alert">Не удалось войти. Проверьте email и пароль.</div>'
    : ''
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Вход в AERA</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #080b10; color: #f5f7fb; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: radial-gradient(circle at 50% 10%, #15213a 0, #080b10 45%); }
    main { width: min(100%, 420px); padding: 32px; border: 1px solid rgba(255,255,255,.11); border-radius: 24px; background: rgba(15,19,27,.92); box-shadow: 0 24px 80px rgba(0,0,0,.42); }
    .brand { font-size: 13px; letter-spacing: .22em; font-weight: 750; color: #9eb8ff; }
    h1 { margin: 14px 0 8px; font-size: 30px; line-height: 1.08; }
    p { margin: 0 0 24px; color: #9ca7b8; line-height: 1.55; }
    label { display: grid; gap: 8px; margin: 16px 0; font-size: 13px; color: #c7ceda; }
    input { width: 100%; padding: 13px 14px; border: 1px solid rgba(255,255,255,.13); border-radius: 12px; background: #0a0e15; color: #fff; font: inherit; outline: none; }
    input:focus { border-color: #6f92ff; box-shadow: 0 0 0 3px rgba(111,146,255,.16); }
    button { width: 100%; margin-top: 10px; border: 0; border-radius: 12px; padding: 14px 16px; background: #f2f5ff; color: #0a0d13; font: inherit; font-weight: 750; cursor: pointer; }
    .error { margin: 0 0 18px; padding: 12px 14px; border-radius: 12px; background: rgba(255,89,89,.12); color: #ffb3b3; font-size: 13px; }
    .security { margin-top: 18px; font-size: 12px; color: #748094; }
  </style>
</head>
<body>
  <main>
    <div class="brand">AERA</div>
    <h1>Войдите в аккаунт</h1>
    <p>После входа браузер безопасно вернёт одноразовый код в приложение AERA. Пароль не передаётся Desktop-клиенту.</p>
    ${error}
    <form method="post" autocomplete="on">
      <input type="hidden" name="code_challenge" value="${escapeHtml(input.codeChallenge)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(input.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(input.state)}">
      <label>Email<input type="email" name="email" maxlength="254" autocomplete="email" required autofocus></label>
      <label>Пароль<input type="password" name="password" maxlength="256" autocomplete="current-password" required></label>
      <button type="submit">Продолжить в AERA</button>
    </form>
    <div class="security">PKCE S256 · одноразовый код · loopback 127.0.0.1</div>
  </main>
</body>
</html>`
}

function stringFormField(body: Record<string, string | File>, key: string, max: number): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > max)
    throw new DesktopAuthorizationError('INVALID_REQUEST')
  return value
}

function userDto(user: Awaited<ReturnType<AuthService['store']['getUser']>>) {
  if (!user) throw new DesktopAuthorizationError('AUTHORIZATION_CODE_INVALID')
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    firstName: user.firstName,
    lastName: user.lastName,
    locale: user.locale ?? 'ru-RU',
    timezone: user.timezone ?? 'Europe/Moscow',
    emailVerifiedAt: user.emailVerifiedAt,
    status: user.status,
    platformRole: user.platformRole ?? 'USER',
  } as const
}

export function registerDesktopAuthRoutes(
  app: Hono<Env>,
  deps: { auth: AuthService; desktopAuth: DesktopAuthorizationService; now: () => Date },
): void {
  const limiter = new RateLimiter(deps.now, 10, 60_000)
  const context = (c: Parameters<typeof authRequestContext>[0], browser = false) => {
    const base = authRequestContext(c, (value) => deps.auth.hashIdentifier(value), undefined, deps.now)
    return browser ? { ...base, client: 'browser/desktop-auth' } : base
  }

  app.get('/auth/desktop/authorize', (c) => {
    try {
      const request = deps.desktopAuth.validateStart({
        codeChallenge: c.req.query('code_challenge') ?? '',
        redirectUri: c.req.query('redirect_uri') ?? '',
        state: c.req.query('state') ?? '',
      })
      browserHeaders(c.res.headers)
      return c.html(authorizationHtml(request))
    } catch (error) {
      if (error instanceof DesktopAuthorizationError) {
        browserHeaders(c.res.headers)
        return c.html('Некорректный запрос авторизации AERA.', 400)
      }
      throw error
    }
  })

  app.post('/auth/desktop/authorize', async (c) => {
    try {
      const body = (await c.req.parseBody()) as Record<string, string | File>
      const email = stringFormField(body, 'email', 254)
      const password = stringFormField(body, 'password', 256)
      const request = {
        codeChallenge: stringFormField(body, 'code_challenge', 128),
        redirectUri: stringFormField(body, 'redirect_uri', 256),
        state: stringFormField(body, 'state', 128),
      }
      const validated = deps.desktopAuth.validateStart(request)
      if (!limiter.allow(`email:${deps.auth.hashIdentifier(email.trim().toLowerCase())}`)) {
        browserHeaders(c.res.headers)
        return c.html(authorizationHtml({ ...validated, error: true }), 429)
      }
      const granted = await deps.desktopAuth.authorizePassword(
        { email, password, ...validated },
        context(c, true),
      )
      const redirect = new URL(granted.redirectUri)
      redirect.searchParams.set('code', granted.code)
      redirect.searchParams.set('state', granted.state)
      browserHeaders(c.res.headers)
      return c.redirect(redirect.toString(), 303)
    } catch (error) {
      if (error instanceof DesktopAuthorizationError) {
        if (error.code === 'INVALID_CREDENTIALS') {
          const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, string | File>
          try {
            const request = deps.desktopAuth.validateStart({
              codeChallenge: stringFormField(body, 'code_challenge', 128),
              redirectUri: stringFormField(body, 'redirect_uri', 256),
              state: stringFormField(body, 'state', 128),
            })
            browserHeaders(c.res.headers)
            return c.html(authorizationHtml({ ...request, error: true }), 401)
          } catch {
            // Fall through to the generic request error below.
          }
        }
        browserHeaders(c.res.headers)
        return c.html('Некорректный запрос авторизации AERA.', 400)
      }
      throw error
    }
  })

  app.post('/auth/desktop/exchange', async (c) => {
    try {
      const body = await jsonObject(c)
      const session = await deps.desktopAuth.exchange(
        {
          code: stringField(body, 'code', { max: 128 })!,
          codeVerifier: stringField(body, 'codeVerifier', { max: 128 })!,
          redirectUri: stringField(body, 'redirectUri', { max: 256 })!,
        },
        context(c),
      )
      const user = await deps.auth.store.getUser(session.userId)
      return c.json<AuthSessionDto>({
        sessionId: session.sessionId,
        accessToken: session.accessToken,
        accessExpiresAt: session.accessExpiresAt,
        refreshToken: session.refreshToken,
        refreshExpiresAt: session.refreshExpiresAt,
        user: userDto(user),
        emailVerificationRequired: user?.emailVerifiedAt === null,
      })
    } catch (error) {
      if (error instanceof DesktopAuthorizationError)
        return c.json(
          {
            error: {
              code: error.code,
              messageKey: `errors.auth.${error.code}`,
              requestId: c.get('requestId'),
            },
          },
          400,
        )
      throw error
    }
  })
}
