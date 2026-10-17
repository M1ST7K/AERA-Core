import { randomUUID } from 'node:crypto'
import type { AuthService, AuthSessionContext, SecuritySettingsStore } from '@aera/auth'
import type { Hono } from 'hono'
import {
  base64Lines,
  escapeHtml,
  headerValue,
  mailbox,
  sendSmtpDelivery,
  type SmtpSender,
} from './email'
import { bearer, HttpError, jsonObject, type Env } from './http'

export type LoginEvent = {
  userId: string
  email: string
  displayName: string
  context: AuthSessionContext
  at: Date
}

export type LoginAlertEmail = { to: string; subject: string; text: string; html: string }
export type LoginAlertTransport = (email: LoginAlertEmail) => Promise<void>

const BROWSERS: readonly [RegExp, string][] = [
  [/YaBrowser\//, 'Яндекс Браузер'],
  [/Edg(A|iOS)?\//, 'Edge'],
  [/OPR\//, 'Opera'],
  [/(Firefox|FxiOS)\//, 'Firefox'],
  [/(Chrome|CriOS)\//, 'Chrome'],
  [/Version\/[\d.]+.*Safari\//, 'Safari'],
]
const SYSTEMS: readonly [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
]

/** Human-readable device from the display-only session metadata; null when it is not known. */
export function describeDevice(context: Pick<AuthSessionContext, 'client' | 'userAgent'>) {
  if (context.client.startsWith('desktop')) return 'Приложение AERA для компьютера'
  const agent = context.userAgent ?? ''
  const browser = BROWSERS.find(([pattern]) => pattern.test(agent))?.[1]
  const system = SYSTEMS.find(([pattern]) => pattern.test(agent))?.[1]
  if (!browser && !system) return null
  return [browser, system].filter(Boolean).join(' · ')
}

function formatMoscowTime(at: Date): string {
  return `${new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Moscow',
  }).format(at)} (МСК)`
}

function siteUrl(base: string, path: string): string {
  const url = new URL(base)
  url.pathname = path
  url.search = ''
  url.hash = ''
  return url.toString()
}

/** Same visual language as the verification email: dark frame, cream card, one clear action. */
export function loginAlertEmail(event: LoginEvent, baseUrl: string): LoginAlertEmail {
  const name = event.displayName.trim() || 'пользователь AERA'
  const when = formatMoscowTime(event.at)
  const device = describeDevice(event.context) ?? 'Не удалось определить'
  const resetUrl = siteUrl(baseUrl, '/reset-password')
  const securityUrl = siteUrl(baseUrl, '/account/security')
  const subject = 'Вход в аккаунт AERA'
  const text = [
    `Здравствуйте, ${name}.`,
    '',
    'В ваш аккаунт AERA выполнен вход.',
    `Когда: ${when}`,
    `Устройство: ${device}`,
    '',
    'Если это были вы, ничего делать не нужно.',
    `Если нет — смените пароль: ${resetUrl}`,
    `и завершите чужие сеансы: ${securityUrl}`,
    '',
    'Отключить такие письма можно в разделе «Безопасность» личного кабинета.',
  ].join('\n')
  const row = (label: string, value: string) =>
    `<tr><td style="padding:10px 0;border-bottom:1px solid #e7e0d4;color:#7a746a;font-size:13px;width:38%;">${label}</td><td style="padding:10px 0;border-bottom:1px solid #e7e0d4;color:#0b0c10;font-size:14px;font-weight:700;">${escapeHtml(value)}</td></tr>`
  const html = `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${subject}</title>
  </head>
  <body style="margin:0;padding:0;background:#0b0c10;color:#0b0c10;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">Новый вход в AERA: ${escapeHtml(device)}, ${escapeHtml(when)}.</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#0b0c10;">
      <tr>
        <td align="center" style="padding:40px 16px 48px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;">
            <tr>
              <td style="padding:0 6px 20px;color:#fffaf1;font-size:18px;font-weight:800;letter-spacing:.18em;">AERA</td>
            </tr>
            <tr>
              <td style="overflow:hidden;border:1px solid rgba(255,250,241,.14);border-radius:28px;background:#fffaf1;box-shadow:0 30px 70px rgba(0,0,0,.24);">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td style="height:6px;background:#7e8cba;font-size:0;line-height:0;">&nbsp;</td>
                  </tr>
                  <tr>
                    <td style="padding:42px 42px 12px;">
                      <div style="margin:0 0 12px;color:#7a746a;font-size:11px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;">Безопасность аккаунта</div>
                      <h1 style="margin:0;color:#0b0c10;font-size:32px;line-height:1.1;letter-spacing:-.04em;">Новый вход в аккаунт</h1>
                      <p style="margin:18px 0 0;color:#56524c;font-size:16px;line-height:1.65;">Здравствуйте, ${escapeHtml(name)}. В ваш аккаунт AERA только что выполнен вход.</p>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:8px 42px 6px;">
                      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                        ${row('Когда', when)}
                        ${row('Устройство', device)}
                      </table>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:18px 42px 12px;">
                      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                        <tr>
                          <td style="padding:14px 16px;border:1px solid #ded8cd;border-radius:14px;background:#f6f0e6;color:#625d55;font-size:13px;line-height:1.45;">
                            Если это были вы, ничего делать не нужно. Если нет — <strong style="color:#0b0c10;">смените пароль</strong> и завершите чужие сеансы.
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:14px 42px 42px;">
                      <a href="${escapeHtml(resetUrl)}" style="display:inline-block;margin:0 8px 8px 0;padding:14px 22px;border-radius:999px;background:#0b0c10;color:#fffaf1;text-decoration:none;font-size:14px;font-weight:700;">Сменить пароль</a>
                      <a href="${escapeHtml(securityUrl)}" style="display:inline-block;margin:0 0 8px;padding:13px 21px;border:1px solid #0b0c10;border-radius:999px;color:#0b0c10;text-decoration:none;font-size:14px;font-weight:700;">Активные сеансы</a>
                      <p style="margin:18px 0 0;color:#8a8379;font-size:12px;line-height:1.6;">Отключить такие письма можно в разделе «Безопасность» личного кабинета.</p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 6px 0;color:rgba(255,250,241,.46);font-size:11px;line-height:1.55;">AERA · aera-platform.ru<br>Аналитика CRM без ручной сборки отчётов.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`
  return { to: event.email, subject, text, html }
}

export function smtpLoginAlertTransport(options: {
  host: string
  port: number
  username: string
  password: string
  from: string
  timeoutMs?: number
  sender?: SmtpSender
}): LoginAlertTransport {
  return async (email) => {
    const recipient = mailbox(email.to, 'recipient')
    const boundary = `aera-${randomUUID()}`
    const data = [
      `From: ${headerValue(options.from, 'from')}`,
      `To: ${recipient}`,
      `Date: ${new Date().toUTCString()}`,
      `Subject: =?UTF-8?B?${Buffer.from(email.subject, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(email.text),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(email.html),
      `--${boundary}--`,
    ].join('\r\n')
    await (options.sender ?? sendSmtpDelivery)({
      host: options.host,
      port: options.port,
      username: options.username,
      password: options.password,
      envelopeFrom: mailbox(options.from, 'from'),
      recipient,
      data,
      timeoutMs: options.timeoutMs ?? 10_000,
    })
  }
}

export function resendLoginAlertTransport(options: {
  apiKey: string
  from: string
  fetch?: typeof fetch
}): LoginAlertTransport {
  return async (email) => {
    const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
    const response = await doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: options.from,
        to: [email.to],
        subject: email.subject,
        text: email.text,
        html: email.html,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`login alert email provider returned ${response.status}`)
  }
}

/** Local/demo only: records that an alert would be sent without printing personal data. */
export const consoleLoginAlertTransport: LoginAlertTransport = async () => {
  console.warn('[api] local login alert email suppressed')
}

/**
 * Emails the account owner after a password sign-in unless they turned alerts off. Delivery runs
 * after the login response and never fails or delays the sign-in itself.
 */
export class LoginAlerts {
  constructor(
    private readonly settings: SecuritySettingsStore,
    private readonly transport: LoginAlertTransport,
    private readonly baseUrl: string,
  ) {}

  notify(event: LoginEvent): Promise<void> {
    return this.send(event).catch(() => console.error('[api] login alert delivery failed'))
  }

  private async send(event: LoginEvent): Promise<void> {
    if (!(await this.settings.getSecuritySettings(event.userId)).loginAlerts) return
    await this.transport(loginAlertEmail(event, this.baseUrl))
  }
}

export function registerSecuritySettingsRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; settings: SecuritySettingsStore; now?: () => Date },
): void {
  const now = options.now ?? (() => new Date())

  app.get('/me/security', async (c) => {
    const { userId } = await options.auth.resolveAccess(bearer(c.req.header('authorization')))
    return c.json(await options.settings.getSecuritySettings(userId))
  })

  app.patch('/me/security', async (c) => {
    const { userId } = await options.auth.resolveAccess(bearer(c.req.header('authorization')))
    const body = await jsonObject(c)
    if (typeof body['loginAlerts'] !== 'boolean')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { loginAlerts: 'INVALID' })
    return c.json(
      await options.settings.updateSecuritySettings(
        userId,
        { loginAlerts: body['loginAlerts'] },
        now().toISOString(),
      ),
    )
  })
}
