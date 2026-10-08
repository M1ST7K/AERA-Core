import type { VerificationEmail, VerificationMailer } from '@aera/auth'

export type VerificationEmailConfig = {
  from: string
  verifyUrl: string
}

function verificationUrl(base: string, token: string): string {
  const url = new URL(base)
  // Fragments are never sent in HTTP requests, so the one-time token stays out of access logs
  // and Referer headers. The website reads it client-side, clears the fragment and POSTs it.
  url.hash = `token=${encodeURIComponent(token)}`
  return url.toString()
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

function message(input: VerificationEmail, config: VerificationEmailConfig) {
  const url = verificationUrl(config.verifyUrl, input.token)
  const name = input.displayName.trim() || 'пользователь AERA'
  const expires = new Date(input.expiresAt).toLocaleString('ru-RU', { timeZone: 'UTC' })
  const text = [
    `Здравствуйте, ${name}.`,
    '',
    'Подтвердите электронную почту для аккаунта AERA:',
    url,
    '',
    `Ссылка действует до ${expires} UTC.`,
    'Если вы не создавали аккаунт AERA, просто проигнорируйте это письмо.',
  ].join('\n')
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f2eee6;color:#0b0c10;padding:32px"><div style="max-width:560px;margin:0 auto;background:#fffaf1;border-radius:24px;padding:32px"><p style="letter-spacing:.16em;font-size:12px">AERA</p><h1 style="font-size:28px;line-height:1.1">Подтвердите электронную почту</h1><p>Здравствуйте, ${escapeHtml(name)}.</p><p>Подтвердите адрес, чтобы завершить создание аккаунта и перейти к подключению первой интеграции.</p><p style="margin:28px 0"><a href="${escapeHtml(url)}" style="display:inline-block;background:#0b0c10;color:#fffaf1;text-decoration:none;padding:14px 22px;border-radius:999px">Подтвердить почту</a></p><p style="font-size:13px;color:#68655f">Ссылка действует до ${escapeHtml(expires)} UTC. Если вы не создавали аккаунт AERA, письмо можно проигнорировать.</p></div></body></html>`
  return { url, text, html }
}

/** Local/demo only. Never use this transport in production. */
export class ConsoleVerificationMailer implements VerificationMailer {
  constructor(private readonly config: VerificationEmailConfig) {}

  async sendVerification(input: VerificationEmail): Promise<void> {
    const { url } = message(input, this.config)
    console.info(`[api] local email verification URL for ${input.email}: ${url}`)
  }
}

/** Minimal Resend REST adapter; no SDK is required and no token is logged. */
export class ResendVerificationMailer implements VerificationMailer {
  constructor(
    private readonly options: VerificationEmailConfig & {
      apiKey: string
      fetch?: typeof fetch
      timeoutMs?: number
    },
  ) {}

  async sendVerification(input: VerificationEmail): Promise<void> {
    const body = message(input, this.options)
    const doFetch = this.options.fetch ?? globalThis.fetch.bind(globalThis)
    const response = await doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: this.options.from,
        to: [input.email],
        subject: 'Подтвердите почту — AERA',
        text: body.text,
        html: body.html,
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    })
    if (!response.ok) throw new Error(`verification email provider returned ${response.status}`)
  }
}
