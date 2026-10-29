import { randomUUID } from 'node:crypto'
import { base64Lines, headerValue, mailbox, sendSmtpDelivery, type SmtpSender } from './email'
import type { SalesMail } from './sales-routes'

export type SalesEmailConfig =
  | { provider: 'resend'; apiKey: string; from: string }
  | {
      provider: 'smtp'
      host: string
      port: number
      username: string
      password: string
      from: string
    }

type SalesMailOptions = {
  fetch?: typeof fetch
  smtpSender?: SmtpSender
  timeoutMs?: number
  acceptanceId?: () => string
}

function authorisedSender(
  requested: string,
  configured: string,
): {
  requested: string
  configured: string
} {
  const requestedMailbox = mailbox(requested, 'sales sender')
  const configuredMailbox = mailbox(configured, 'from')
  if (requestedMailbox.toLowerCase() !== configuredMailbox.toLowerCase()) {
    throw new Error('Sales sender is not authorised by the configured mail transport')
  }
  return { requested: requestedMailbox, configured: configuredMailbox }
}

function smtpMessage(input: { from: string; to: string; subject: string; text: string }): string {
  const from = headerValue(input.from, 'from')
  const recipient = mailbox(input.to, 'recipient')
  const subject = headerValue(input.subject, 'subject')
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`
  return [
    `From: ${from}`,
    `To: ${recipient}`,
    `Date: ${new Date().toUTCString()}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(input.text),
  ].join('\r\n')
}

/**
 * Production Sales transport. It deliberately reuses only the already-authorised AERA sender.
 * A Sales mailbox with another address is metadata until that mailbox has its own provider auth.
 */
export function createSalesMail(
  config: SalesEmailConfig,
  options: SalesMailOptions = {},
): SalesMail {
  if (config.provider === 'resend') {
    return async (input) => {
      authorisedSender(input.from, config.from)
      const recipient = mailbox(input.to, 'recipient')
      const subject = headerValue(input.subject, 'subject')
      const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
      const response = await doFetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: config.from,
          to: [recipient],
          subject,
          text: input.text,
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      })
      if (!response.ok) throw new Error(`sales email provider returned ${response.status}`)
      const payload: unknown = await response.json().catch(() => null)
      const id =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)['id']
          : null
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('sales email provider returned no acceptance id')
      }
      return { acceptanceId: `resend:${id}` }
    }
  }

  return async (input) => {
    const sender = authorisedSender(input.from, config.from)
    const recipient = mailbox(input.to, 'recipient')
    const send = options.smtpSender ?? sendSmtpDelivery
    await send({
      host: config.host,
      port: config.port,
      username: config.username,
      password: config.password,
      envelopeFrom: sender.configured,
      recipient,
      data: smtpMessage({
        from: config.from,
        to: recipient,
        subject: input.subject,
        text: input.text,
      }),
      timeoutMs: options.timeoutMs ?? 10_000,
    })
    const id = (options.acceptanceId ?? randomUUID)()
    return { acceptanceId: `smtp-accepted:${id}` }
  }
}
