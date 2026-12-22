import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { connect as connectTls, type TLSSocket } from 'node:tls'
import {
  verificationCodeFromToken,
  type VerificationEmail,
  type VerificationMailer,
} from '@aera/auth'

export type VerificationEmailConfig = {
  from: string
  verifyUrl: string
}

export type SmtpDelivery = {
  host: string
  /** Optional pre-validated IP address to pin the TLS connection while preserving SNI. */
  resolvedIp?: string
  port: number
  username: string
  password: string
  envelopeFrom: string
  recipient: string
  data: string
  timeoutMs: number
}

export type SmtpSender = (delivery: SmtpDelivery) => Promise<void>

function registrationUrl(base: string): string {
  const url = new URL(base)
  url.pathname = '/register'
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function escapeHtml(value: string): string {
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
  const code = verificationCodeFromToken(input.token)
  if (!code) throw new Error('verification email token does not contain a six-digit code')
  const formattedCode = `${code.slice(0, 3)} ${code.slice(3)}`
  const name = input.displayName.trim() || 'пользователь AERA'
  const url = registrationUrl(config.verifyUrl)
  const text = [
    `Здравствуйте, ${name}.`,
    '',
    'Ваш код подтверждения AERA:',
    formattedCode,
    '',
    'Код действует 10 минут.',
    'Вернитесь на страницу регистрации и введите эти шесть цифр:',
    url,
    '',
    'Если вы не создавали аккаунт AERA, просто проигнорируйте это письмо.',
  ].join('\n')
  const html = `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Код подтверждения AERA</title>
  </head>
  <body style="margin:0;padding:0;background:#0b0c10;color:#0b0c10;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">Код подтверждения AERA действует 10 минут.</div>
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
                    <td style="padding:42px 42px 18px;">
                      <div style="margin:0 0 12px;color:#7a746a;font-size:11px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;">Подтверждение регистрации</div>
                      <h1 style="margin:0;color:#0b0c10;font-size:34px;line-height:1.08;letter-spacing:-.04em;">Один шаг — и аккаунт готов.</h1>
                      <p style="margin:20px 0 0;color:#56524c;font-size:16px;line-height:1.65;">Здравствуйте, ${escapeHtml(name)}. Введите код ниже на странице регистрации AERA.</p>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:10px 42px 6px;">
                      <div style="padding:24px 18px;border-radius:20px;background:#0b0c10;text-align:center;">
                        <div style="margin:0 0 9px;color:#9ba4c9;font-size:10px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;">Ваш код</div>
                        <div style="color:#fffaf1;font-size:42px;font-weight:800;line-height:1;letter-spacing:.18em;font-variant-numeric:tabular-nums;">${escapeHtml(formattedCode)}</div>
                      </div>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:18px 42px 12px;">
                      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                        <tr>
                          <td style="padding:14px 16px;border:1px solid #ded8cd;border-radius:14px;background:#f6f0e6;color:#625d55;font-size:13px;line-height:1.45;">
                            Код действует <strong style="color:#0b0c10;">10 минут</strong>. Повторная отправка создаст новый код и отменит предыдущий.
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:14px 42px 42px;">
                      <a href="${escapeHtml(url)}" style="display:inline-block;padding:14px 22px;border-radius:999px;background:#0b0c10;color:#fffaf1;text-decoration:none;font-size:14px;font-weight:700;">Вернуться к регистрации</a>
                      <p style="margin:22px 0 0;color:#8a8379;font-size:12px;line-height:1.6;">Если вы не создавали аккаунт AERA, ничего делать не нужно. Никому не сообщайте этот код.</p>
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
  return { code, url, text, html }
}

/** A header or address is malformed; sending it again never helps. */
export class MailAddressError extends Error {
  constructor(
    readonly label: string,
    message: string,
  ) {
    super(message)
    this.name = 'MailAddressError'
  }
}

export function headerValue(value: string, label: string): string {
  if (!value || /[\r\n]/.test(value))
    throw new MailAddressError(label, `SMTP ${label} header is invalid`)
  return value
}

export function mailbox(value: string, label: string): string {
  const safe = headerValue(value, label).trim()
  const angle = safe.match(/<\s*([^<>]+)\s*>$/)
  const address = (angle?.[1] ?? safe).trim()
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address))
    throw new MailAddressError(label, `SMTP ${label} mailbox is invalid`)
  return address
}

export function base64Lines(value: string): string {
  const encoded = Buffer.from(value, 'utf8').toString('base64')
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? ''
}

function smtpMessage(input: VerificationEmail, config: VerificationEmailConfig): string {
  const body = message(input, config)
  const from = headerValue(config.from, 'from')
  const recipient = mailbox(input.email, 'recipient')
  const boundary = `aera-${randomUUID()}`
  const subject = `=?UTF-8?B?${Buffer.from('Код подтверждения — AERA', 'utf8').toString('base64')}?=`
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

function dotStuff(value: string): string {
  return value.replace(/(^|\r\n)\./g, '$1..')
}

function openSmtpSocket(
  host: string,
  port: number,
  timeoutMs: number,
  resolvedIp?: string,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = connectTls({
      host: resolvedIp ?? host,
      port,
      servername: host,
      rejectUnauthorized: true,
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('SMTP TLS connection timed out'))
    }, timeoutMs)
    const onError = (error: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    }
    socket.once('error', onError)
    socket.once('secureConnect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('error', onError)
      resolve(socket)
    })
  })
}

type SmtpLineIterator = AsyncIterator<string>

type SmtpReply = {
  code: number
  text: string
}

async function nextSmtpLine(
  iterator: SmtpLineIterator,
  timeoutMs: number,
  socketError: () => Error | undefined,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(socketError() ?? new Error('SMTP reply timed out')), timeoutMs)
  })
  try {
    const result = await Promise.race([iterator.next(), timeout])
    if (result.done) throw socketError() ?? new Error('SMTP connection closed before reply')
    return result.value
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readSmtpReply(
  iterator: SmtpLineIterator,
  timeoutMs: number,
  socketError: () => Error | undefined,
): Promise<SmtpReply> {
  let expectedCode: number | undefined
  const lines: string[] = []
  for (;;) {
    const line = await nextSmtpLine(iterator, timeoutMs, socketError)
    const match = /^(\d{3})([ -])(.*)$/.exec(line)
    if (!match) throw new Error('SMTP provider returned a malformed reply')
    const code = Number(match[1])
    if (expectedCode === undefined) expectedCode = code
    if (code !== expectedCode) throw new Error('SMTP provider returned inconsistent reply codes')
    lines.push(line)
    if (match[2] === ' ') return { code, text: lines.join('\n') }
  }
}

/**
 * The server answered with an unexpected reply code. Per RFC 5321 a 4xx reply is transient and a
 * 5xx reply is permanent; `stage` tells a refused recipient from a refused message.
 */
export class SmtpReplyError extends Error {
  constructor(
    readonly code: number,
    readonly stage: string,
    text: string,
  ) {
    super(`SMTP ${stage} failed with status ${code}: ${text}`)
    this.name = 'SmtpReplyError'
  }

  get permanent(): boolean {
    return this.code >= 500
  }
}

function assertReply(reply: SmtpReply, expected: readonly number[], stage: string): void {
  if (!expected.includes(reply.code)) throw new SmtpReplyError(reply.code, stage, reply.text)
}

/**
 * The message was transmitted but its acceptance was never confirmed (timeout, dropped
 * connection). It may have been delivered, so it must not be sent again.
 */
export class SmtpUnconfirmedDeliveryError extends Error {
  constructor(cause: unknown) {
    super(`SMTP delivery unconfirmed: ${cause instanceof Error ? cause.message : 'no reply'}`, {
      cause,
    })
    this.name = 'SmtpUnconfirmedDeliveryError'
  }
}

export async function sendSmtpDelivery(delivery: SmtpDelivery): Promise<void> {
  if (delivery.username.includes('\0') || delivery.password.includes('\0'))
    throw new Error('SMTP credentials contain an invalid null byte')

  const socket = await openSmtpSocket(
    delivery.host,
    delivery.port,
    delivery.timeoutMs,
    delivery.resolvedIp,
  )
  let lastSocketError: Error | undefined
  const onSocketError = (error: Error) => {
    lastSocketError = error
  }
  socket.on('error', onSocketError)
  const lines = createInterface({ input: socket, crlfDelay: Infinity })
  const iterator = lines[Symbol.asyncIterator]()
  const read = () => readSmtpReply(iterator, delivery.timeoutMs, () => lastSocketError)
  const command = async (value: string, expected: readonly number[], stage: string) => {
    socket.write(`${value}\r\n`)
    assertReply(await read(), expected, stage)
  }

  try {
    assertReply(await read(), [220], 'greeting')
    await command('EHLO aera-platform.ru', [250], 'EHLO')
    const auth = Buffer.from(`\0${delivery.username}\0${delivery.password}`, 'utf8').toString(
      'base64',
    )
    await command(`AUTH PLAIN ${auth}`, [235], 'authentication')
    await command(`MAIL FROM:<${delivery.envelopeFrom}>`, [250], 'MAIL FROM')
    await command(`RCPT TO:<${delivery.recipient}>`, [250, 251], 'RCPT TO')
    await command('DATA', [354], 'DATA')
    socket.write(`${dotStuff(delivery.data)}\r\n.\r\n`)
    // The message is out: without a reply the server may still have accepted it.
    const reply = await read().catch((error: unknown) => {
      throw new SmtpUnconfirmedDeliveryError(error)
    })
    assertReply(reply, [250], 'message delivery')
    socket.write('QUIT\r\n')
  } finally {
    lines.close()
    socket.off('error', onSocketError)
    socket.end()
    socket.destroy()
  }
}

/** Local/demo only. Never use this transport in production. */
export class ConsoleVerificationMailer implements VerificationMailer {
  constructor(private readonly config: VerificationEmailConfig) {}

  async sendVerification(input: VerificationEmail): Promise<void> {
    const { code } = message(input, this.config)
    console.warn(`[api] local email verification code for ${input.email}: ${code}`)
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
        subject: 'Код подтверждения — AERA',
        text: body.text,
        html: body.html,
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    })
    if (!response.ok) throw new Error(`verification email provider returned ${response.status}`)
  }
}

/** Implicit-TLS SMTP adapter for providers such as Timeweb Mail (port 465). */
export class SmtpVerificationMailer implements VerificationMailer {
  constructor(
    private readonly options: VerificationEmailConfig & {
      host: string
      port: number
      username: string
      password: string
      timeoutMs?: number
      sender?: SmtpSender
    },
  ) {}

  async sendVerification(input: VerificationEmail): Promise<void> {
    const recipient = mailbox(input.email, 'recipient')
    const envelopeFrom = mailbox(this.options.from, 'from')
    const sender = this.options.sender ?? sendSmtpDelivery
    await sender({
      host: this.options.host,
      port: this.options.port,
      username: this.options.username,
      password: this.options.password,
      envelopeFrom,
      recipient,
      data: smtpMessage(input, this.options),
      timeoutMs: this.options.timeoutMs ?? 10_000,
    })
  }
}
