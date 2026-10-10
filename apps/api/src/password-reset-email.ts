import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { connect as connectTls, type TLSSocket } from 'node:tls'
import type { PasswordResetEmail, PasswordResetMailer } from '@aera/auth'

export type PasswordResetEmailConfig = { from: string; baseUrl: string }

function resetUrl(base: string, token: string): string {
  const url = new URL(base)
  url.pathname = '/reset-password'
  url.search = ''
  url.hash = ''
  url.searchParams.set('token', token)
  return url.toString()
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    if (character === '&') return '&amp;'
    if (character === '<') return '&lt;'
    if (character === '>') return '&gt;'
    if (character === '"') return '&quot;'
    return '&#39;'
  })
}

function message(input: PasswordResetEmail, config: PasswordResetEmailConfig) {
  const url = resetUrl(config.baseUrl, input.token)
  const name = input.displayName.trim() || 'пользователь AERA'
  const text = [
    `Здравствуйте, ${name}.`,
    '',
    'Получен запрос на смену пароля AERA.',
    'Откройте ссылку ниже и задайте новый пароль:',
    url,
    '',
    'Ссылка действует 30 минут и используется один раз.',
    'После смены пароля AERA завершит все активные сессии.',
    '',
    'Если это были не вы, просто проигнорируйте письмо.',
  ].join('\n')
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Смена пароля — AERA</title></head><body style="margin:0;padding:40px 16px;background:#0b0c10;font-family:Arial,Helvetica,sans-serif;color:#0b0c10"><table role="presentation" width="100%"><tr><td align="center"><table role="presentation" width="100%" style="max-width:600px"><tr><td style="padding:0 6px 20px;color:#fffaf1;font-size:18px;font-weight:800;letter-spacing:.18em">AERA</td></tr><tr><td style="padding:40px;border-radius:28px;background:#fffaf1"><div style="margin-bottom:12px;color:#7a746a;font-size:11px;font-weight:700;letter-spacing:.16em;text-transform:uppercase">Безопасность аккаунта</div><h1 style="margin:0 0 20px;font-size:34px;line-height:1.08">Задайте новый пароль.</h1><p style="color:#56524c;font-size:16px;line-height:1.65">Здравствуйте, ${escapeHtml(name)}. Ссылка ниже действует 30 минут и только один раз.</p><p style="margin:28px 0"><a href="${escapeHtml(url)}" style="display:inline-block;padding:14px 22px;border-radius:999px;background:#0b0c10;color:#fffaf1;text-decoration:none;font-weight:700">Сменить пароль</a></p><p style="color:#8a8379;font-size:12px;line-height:1.6">После смены пароля все активные сессии AERA будут завершены. Если вы не запрашивали смену пароля, ничего делать не нужно.</p></td></tr></table></td></tr></table></body></html>`
  return { url, text, html }
}

export class ResendPasswordResetMailer implements PasswordResetMailer {
  constructor(
    private readonly options: PasswordResetEmailConfig & {
      apiKey: string
      fetch?: typeof fetch
      timeoutMs?: number
    },
  ) {}

  async sendPasswordReset(input: PasswordResetEmail): Promise<void> {
    const body = message(input, this.options)
    const response = await (this.options.fetch ?? globalThis.fetch.bind(globalThis))(
      'https://api.resend.com/emails',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: this.options.from,
          to: [input.email],
          subject: 'Смена пароля — AERA',
          text: body.text,
          html: body.html,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      },
    )
    if (!response.ok) throw new Error(`password reset provider returned ${response.status}`)
  }
}

function headerValue(value: string, label: string): string {
  if (!value || /[\r\n]/.test(value)) throw new Error(`SMTP ${label} header is invalid`)
  return value
}

function mailbox(value: string, label: string): string {
  const safe = headerValue(value, label).trim()
  const angle = safe.match(/<\s*([^<>]+)\s*>$/)
  const address = (angle?.[1] ?? safe).trim()
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address))
    throw new Error(`SMTP ${label} mailbox is invalid`)
  return address
}

function base64Lines(value: string): string {
  const encoded = Buffer.from(value, 'utf8').toString('base64')
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? ''
}

function smtpMessage(input: PasswordResetEmail, config: PasswordResetEmailConfig): string {
  const body = message(input, config)
  const from = headerValue(config.from, 'from')
  const recipient = mailbox(input.email, 'recipient')
  const boundary = `aera-${randomUUID()}`
  const subject = `=?UTF-8?B?${Buffer.from('Смена пароля — AERA', 'utf8').toString('base64')}?=`
  return [
    `From: ${from}`,
    `To: ${recipient}`,
    `Date: ${new Date().toUTCString()}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(body.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(body.html),
    `--${boundary}--`,
  ].join('\r\n')
}

async function sendImplicitTlsSmtp(input: {
  host: string
  port: number
  username: string
  password: string
  from: string
  recipient: string
  data: string
  timeoutMs: number
}): Promise<void> {
  const socket = await new Promise<TLSSocket>((resolve, reject) => {
    const client = connectTls({
      host: input.host,
      port: input.port,
      servername: input.host,
      rejectUnauthorized: true,
    })
    const timer = setTimeout(() => {
      client.destroy()
      reject(new Error('SMTP TLS connection timed out'))
    }, input.timeoutMs)
    client.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    client.once('secureConnect', () => {
      clearTimeout(timer)
      resolve(client)
    })
  })

  const lines = createInterface({ input: socket, crlfDelay: Infinity })
  const iterator = lines[Symbol.asyncIterator]()
  const readReply = async (): Promise<number> => {
    for (;;) {
      const result = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SMTP reply timed out')), input.timeoutMs),
        ),
      ])
      if (result.done) throw new Error('SMTP connection closed')
      const match = /^(\d{3})([ -])/.exec(result.value)
      if (!match) throw new Error('SMTP malformed reply')
      if (match[2] === ' ') return Number(match[1])
    }
  }
  const command = async (value: string, allowed: readonly number[]) => {
    socket.write(`${value}\r\n`)
    const code = await readReply()
    if (!allowed.includes(code)) throw new Error(`SMTP command failed with ${code}`)
  }

  try {
    if ((await readReply()) !== 220) throw new Error('SMTP greeting failed')
    await command('EHLO aera-platform.ru', [250])
    const auth = Buffer.from(`\0${input.username}\0${input.password}`, 'utf8').toString('base64')
    await command(`AUTH PLAIN ${auth}`, [235])
    await command(`MAIL FROM:<${mailbox(input.from, 'from')}>`, [250])
    await command(`RCPT TO:<${mailbox(input.recipient, 'recipient')}>`, [250, 251])
    await command('DATA', [354])
    socket.write(`${input.data.replace(/(^|\r\n)\./g, '$1..')}\r\n.\r\n`)
    if ((await readReply()) !== 250) throw new Error('SMTP message rejected')
    socket.write('QUIT\r\n')
  } finally {
    lines.close()
    socket.end()
    socket.destroy()
  }
}

export class SmtpPasswordResetMailer implements PasswordResetMailer {
  constructor(
    private readonly options: PasswordResetEmailConfig & {
      host: string
      port: number
      username: string
      password: string
      timeoutMs?: number
    },
  ) {}

  async sendPasswordReset(input: PasswordResetEmail): Promise<void> {
    await sendImplicitTlsSmtp({
      host: this.options.host,
      port: this.options.port,
      username: this.options.username,
      password: this.options.password,
      from: this.options.from,
      recipient: input.email,
      data: smtpMessage(input, this.options),
      timeoutMs: this.options.timeoutMs ?? 10_000,
    })
  }
}

/** Local-only recovery transport. The raw token is intentionally printed only in demo mode. */
export class ConsolePasswordResetMailer implements PasswordResetMailer {
  constructor(private readonly baseUrl: string) {}

  async sendPasswordReset(input: PasswordResetEmail): Promise<void> {
    console.warn(
      `[api] local password reset URL for ${input.email}: ${resetUrl(this.baseUrl, input.token)}`,
    )
  }
}
