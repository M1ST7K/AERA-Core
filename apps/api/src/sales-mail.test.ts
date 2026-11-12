import { describe, expect, it, vi } from 'vitest'
import { createSalesMail } from './sales-mail'
import type { SmtpDelivery } from './email'

const INPUT = {
  workspaceId: 'ws_1',
  from: 'sales@aera-platform.ru',
  to: 'buyer@example.com',
  subject: 'Hello',
  text: 'Hello from AERA',
}

describe('Sales mail transport', () => {
  it('marks SMTP accepted only after the configured sender accepts the delivery', async () => {
    const deliveries: SmtpDelivery[] = []
    const mail = createSalesMail(
      {
        provider: 'smtp',
        host: 'smtp.example.com',
        port: 465,
        username: 'sales@aera-platform.ru',
        password: 'secret',
        from: 'AERA Sales <sales@aera-platform.ru>',
      },
      {
        smtpSender: async (delivery) => {
          deliveries.push(delivery)
        },
        acceptanceId: () => 'receipt_1',
      },
    )

    await expect(mail(INPUT)).resolves.toEqual({ acceptanceId: 'smtp-accepted:receipt_1' })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.envelopeFrom).toBe('sales@aera-platform.ru')
    expect(deliveries[0]?.recipient).toBe('buyer@example.com')
    expect(deliveries[0]?.data).toContain('From: AERA Sales <sales@aera-platform.ru>')
  })

  it('attaches a calendar invite and a reply-to address', async () => {
    const deliveries: SmtpDelivery[] = []
    const mail = createSalesMail(
      {
        provider: 'smtp',
        host: 'smtp.example.com',
        port: 465,
        username: 'sales@aera-platform.ru',
        password: 'secret',
        from: 'AERA <sales@aera-platform.ru>',
      },
      { smtpSender: async (delivery) => void deliveries.push(delivery) },
    )
    const ics = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR\r\n'
    await mail({ ...INPUT, replyTo: 'maria@shop.ru', calendar: { method: 'REQUEST', ics } })
    const data = deliveries[0]!.data
    expect(data).toContain('Reply-To: maria@shop.ru')
    expect(data).toMatch(/Content-Type: multipart\/mixed; boundary="aera-/)
    expect(data).toContain(
      'Content-Type: text/calendar; charset=UTF-8; method=REQUEST; name="invite.ics"',
    )
    expect(data).toContain(Buffer.from(ics, 'utf8').toString('base64'))
  })

  it('rejects a Sales mailbox that is not authorised by the configured sender', async () => {
    const smtpSender = vi.fn(async (_delivery: SmtpDelivery) => undefined)
    const mail = createSalesMail(
      {
        provider: 'smtp',
        host: 'smtp.example.com',
        port: 465,
        username: 'system@aera-platform.ru',
        password: 'secret',
        from: 'AERA <system@aera-platform.ru>',
      },
      { smtpSender },
    )

    await expect(mail(INPUT)).rejects.toThrow('not authorised')
    expect(smtpSender).not.toHaveBeenCalled()
  })

  it('does not invent SMTP acceptance when the provider rejects the delivery', async () => {
    const mail = createSalesMail(
      {
        provider: 'smtp',
        host: 'smtp.example.com',
        port: 465,
        username: 'sales@aera-platform.ru',
        password: 'secret',
        from: 'sales@aera-platform.ru',
      },
      {
        smtpSender: async () => {
          throw new Error('provider rejected')
        },
        acceptanceId: () => 'must-not-be-used',
      },
    )

    await expect(mail(INPUT)).rejects.toThrow('provider rejected')
  })

  it('requires a Resend provider acceptance id', async () => {
    const accepted = createSalesMail(
      { provider: 'resend', apiKey: 'secret', from: 'sales@aera-platform.ru' },
      {
        fetch: vi.fn(
          async () =>
            new Response(JSON.stringify({ id: 'email_1' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      },
    )
    await expect(accepted(INPUT)).resolves.toEqual({ acceptanceId: 'resend:email_1' })

    const missing = createSalesMail(
      { provider: 'resend', apiKey: 'secret', from: 'sales@aera-platform.ru' },
      {
        fetch: vi.fn(
          async () =>
            new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
        ),
      },
    )
    await expect(missing(INPUT)).rejects.toThrow('no acceptance id')
  })

  it('rejects header injection before contacting a provider', async () => {
    const smtpSender = vi.fn(async (_delivery: SmtpDelivery) => undefined)
    const mail = createSalesMail(
      {
        provider: 'smtp',
        host: 'smtp.example.com',
        port: 465,
        username: 'sales@aera-platform.ru',
        password: 'secret',
        from: 'sales@aera-platform.ru',
      },
      { smtpSender },
    )

    await expect(mail({ ...INPUT, subject: 'Hello\r\nBcc: attacker@example.com' })).rejects.toThrow(
      'header is invalid',
    )
    expect(smtpSender).not.toHaveBeenCalled()
  })
})
