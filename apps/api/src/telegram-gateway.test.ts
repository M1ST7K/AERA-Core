import { describe, expect, it, vi } from 'vitest'
import { TelegramGatewayPhoneVerificationProvider } from './telegram-gateway'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('TelegramGatewayPhoneVerificationProvider', () => {
  it('sends Telegram-generated verification codes with Bearer authorization', async () => {
    const doFetch = vi.fn(async () =>
      jsonResponse({ ok: true, result: { request_id: 'req_123' } }),
    ) as unknown as typeof fetch
    const provider = new TelegramGatewayPhoneVerificationProvider(
      { accessToken: 'gateway-access-token', senderUsername: 'aera_verify' },
      doFetch,
    )

    await expect(
      provider.sendVerification({
        phoneNumber: '+79991234567',
        ttlSeconds: 300,
        codeLength: 6,
      }),
    ).resolves.toEqual({ requestId: 'req_123' })

    expect(doFetch).toHaveBeenCalledTimes(1)
    const [url, init] = vi.mocked(doFetch).mock.calls[0]!
    expect(url).toBe('https://gatewayapi.telegram.org/sendVerificationMessage')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toEqual({
      authorization: 'Bearer gateway-access-token',
      'content-type': 'application/json',
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      phone_number: '+79991234567',
      code_length: 6,
      ttl: 300,
      sender_username: 'aera_verify',
    })
  })

  it.each([
    ['code_valid', 'valid'],
    ['code_invalid', 'invalid'],
    ['code_max_attempts_exceeded', 'too_many_attempts'],
    ['expired', 'expired'],
  ] as const)('maps verification status %s to %s', async (gatewayStatus, expected) => {
    const doFetch = vi.fn(async () =>
      jsonResponse({
        ok: true,
        result: { verification_status: { status: gatewayStatus } },
      }),
    ) as unknown as typeof fetch
    const provider = new TelegramGatewayPhoneVerificationProvider(
      { accessToken: 'gateway-access-token' },
      doFetch,
    )

    await expect(
      provider.checkVerification({ requestId: 'req_123', code: '123456' }),
    ).resolves.toBe(expected)

    const [url, init] = vi.mocked(doFetch).mock.calls[0]!
    expect(url).toBe('https://gatewayapi.telegram.org/checkVerificationStatus')
    expect(JSON.parse(String(init?.body))).toEqual({ request_id: 'req_123', code: '123456' })
  })

  it('rejects unsuccessful Gateway responses', async () => {
    const doFetch = vi.fn(async () =>
      jsonResponse({ ok: false, error: 'ACCESS_TOKEN_INVALID' }, 401),
    ) as unknown as typeof fetch
    const provider = new TelegramGatewayPhoneVerificationProvider(
      { accessToken: 'gateway-access-token' },
      doFetch,
    )

    await expect(
      provider.sendVerification({
        phoneNumber: '+79991234567',
        ttlSeconds: 300,
        codeLength: 6,
      }),
    ).rejects.toThrow('Telegram Gateway request failed: ACCESS_TOKEN_INVALID')
  })
})
