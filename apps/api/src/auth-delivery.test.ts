import { describe, expect, it, vi } from 'vitest'
import { ResendAuthDelivery } from './auth-delivery'

const message = {
  userId: 'usr_1',
  email: 'owner@example.com',
  firstName: '<Owner>',
  token: 'secret token',
  expiresAt: '2026-09-29T12:00:00.000Z',
}

describe('ResendAuthDelivery', () => {
  it('sends verification links without leaking HTML through user-controlled fields', async () => {
    const doFetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response('{}', { status: 200 }),
    )
    const delivery = new ResendAuthDelivery(
      {
        apiKey: 're_test',
        from: 'AERA <auth@example.com>',
        publicAppUrl: 'https://app.example.com',
      },
      doFetch as unknown as typeof fetch,
    )

    await delivery.sendEmailVerification(message)

    const [url, init] = doFetch.mock.calls[0]!
    expect(url).toBe('https://api.resend.com/emails')
    const body = JSON.parse(String(init?.body)) as {
      to: string[]
      html: string
      text: string
      tags: Array<{ name: string; value: string }>
    }
    expect(body.to).toEqual(['owner@example.com'])
    expect(body.html).toContain('https://app.example.com/verify-email#token=secret%20token')
    expect(body.html).toContain('&lt;Owner&gt;')
    expect(body.html).not.toContain('<Owner>')
    expect(body.text).toContain('secret token')
    expect(body.tags).toEqual([{ name: 'category', value: 'email_verification' }])
  })

  it('throws a generic provider error without response contents or secrets', async () => {
    const doFetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response('provider secret detail', { status: 500 }),
    )
    const delivery = new ResendAuthDelivery(
      {
        apiKey: 're_secret',
        from: 'AERA <auth@example.com>',
        publicAppUrl: 'https://app.example.com',
      },
      doFetch as unknown as typeof fetch,
    )

    await expect(delivery.sendPasswordReset(message)).rejects.toThrow(
      'Auth email delivery failed with status 500',
    )
  })
})
