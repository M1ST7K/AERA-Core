import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { connect as connectTls, type TLSSocket } from 'node:tls'
import type { VerificationEmail, VerificationMailer } from '@aera/auth'

export type VerificationEmailConfig = {
  from: string
  verifyUrl: string
}

export type SmtpDelivery = {
  host: string
  port: number
  username: string
  password: string
  envelopeFrom: string
  recipient: string
  data: string
  timeoutMs: number
}

export type SmtpSender = (delivery: SmtpDelivery) => Promise<void>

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

function smtpMessage(input: VerificationEmail, config: VerificationEmailConfig): string {
  const body = message(input, config)
  const from = headerValue(config.from, 'from')
  const recipient = mailbox(input.email, 'recipient')
  const boundary = `aera-${randomUUID()}`
  const subject = `=?UTF-8?B?${Buffer.from('Подтвердите почту — AERA', 'utf8').toString('base64')}?=`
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

function openSmtpSocket(host: string, port: number, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = connectTls({ host, port, servername: host, rejectUnauthorized: true })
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
    timer = setTimeout(
      () => reject(socketError() ?? new Error('SMTP reply timed out')),
      timeoutMs,
    )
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

function assertReply(reply: SmtpReply, expected: readonly number[], stage: string): void {
  if (!expected.includes(reply.code))
    throw new Error(`SMTP ${stage} failed with status ${reply.code}: ${reply.text}`)
}

async function sendSmtpDelivery(delivery: SmtpDelivery): Promise<void> {
  if (delivery.username.includes('\0') || delivery.password.includes('\0'))
    throw new Error('SMTP credentials contain an invalid null byte')

  const socket = await openSmtpSocket(delivery.host, delivery.port, delivery.timeoutMs)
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
    const auth = Buffer.from(`\0${delivery.username}\0${delivery.password}`, 'utf8').toString('base64')
    await command(`AUTH PLAIN ${auth}`, [235], 'authentication')
    await command(`MAIL FROM:<${delivery.envelopeFrom}>`, [250], 'MAIL FROM')
    await command(`RCPT TO:<${delivery.recipient}>`, [250, 251], 'RCPT TO')
    await command('DATA', [354], 'DATA')
    socket.write(`${dotStuff(delivery.data)}\r\n.\r\n`)
    assertReply(await read(), [250], 'message delivery')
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
    const { url } = message(input, this.config)
    console.warn(`[api] local email verification URL for ${input.email}: ${url}`)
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
