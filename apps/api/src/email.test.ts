import type { VerificationEmail } from '@aera/auth'
import { describe, expect, it, vi } from 'vitest'
import { SmtpVerificationMailer, type SmtpDelivery, type SmtpSender } from './email'

const INPUT: VerificationEmail = {
  email: 'new-user@example.com',
  displayName: 'Новый пользователь',
  token: 'aev_0123456789abcdef_483921',
  expiresAt: '2026-10-09T15:00:00.000Z',
}

function smtpMailer(sender: SmtpSender, from = 'AERA <info@aera-platform.ru>') {
  return new SmtpVerificationMailer({
    host: 'smtp.timeweb.ru',
    port: 465,
    username: 'info@aera-platform.ru',
    password: 'test-password',
    from,
    verifyUrl: 'https://aera-platform.ru/verify-email',
    sender,
  })
}

describe('SMTP verification mailer', () => {
  it('builds a branded code email without exposing the opaque token in headers', async () => {
    let delivery: SmtpDelivery | undefined
    const sender: SmtpSender = async (value) => {
      delivery = value
    }

    await smtpMailer(sender).sendVerification(INPUT)

    expect(delivery).toBeDefined()
    expect(delivery).toMatchObject({
      host: 'smtp.timeweb.ru',
      port: 465,
      username: 'info@aera-platform.ru',
      envelopeFrom: 'info@aera-platform.ru',
      recipient: 'new-user@example.com',
      timeoutMs: 10_000,
    })
    expect(delivery?.data).toContain('Content-Type: multipart/alternative;')
    expect(delivery?.data).toContain('Content-Transfer-Encoding: base64')
    expect(delivery?.data).not.toContain(INPUT.token)
    expect(delivery?.data).not.toContain('Bcc:')
    expect(delivery?.data).not.toContain('483921')
  })

  it('rejects CRLF header injection before opening the SMTP transport', async () => {
    const sender = vi.fn<SmtpSender>()
    const mailer = smtpMailer(sender, 'AERA <info@aera-platform.ru>\r\nBcc: attacker@example.com')

    await expect(mailer.sendVerification(INPUT)).rejects.toThrow('SMTP from header is invalid')
    expect(sender).not.toHaveBeenCalled()
  })

  it('rejects an invalid recipient before opening the SMTP transport', async () => {
    const sender = vi.fn<SmtpSender>()
    const mailer = smtpMailer(sender)

    await expect(
      mailer.sendVerification({
        ...INPUT,
        email: 'victim@example.com\r\nBcc: attacker@example.com',
      }),
    ).rejects.toThrow('SMTP recipient header is invalid')
    expect(sender).not.toHaveBeenCalled()
  })
})
