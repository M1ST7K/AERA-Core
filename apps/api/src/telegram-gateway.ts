import type { PhoneVerificationProvider, PhoneVerificationResult } from '@aera/auth'

export type PhoneGatewayConfig = {
  accessToken: string
  senderUsername?: string
}

type GatewayStatus = {
  request_id?: string
  verification_status?: { status?: string }
}

type GatewayResponse = {
  ok?: boolean
  result?: GatewayStatus
  error?: string
}

const BASE_URL = 'https://gatewayapi.telegram.org/'

/** Concrete adapter for Telegram Gateway; the auth package only sees the provider-neutral port. */
export class TelegramGatewayPhoneVerificationProvider implements PhoneVerificationProvider {
  constructor(
    private readonly config: PhoneGatewayConfig,
    private readonly doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async sendVerification(input: {
    phoneNumber: string
    ttlSeconds: number
    codeLength: number
  }): Promise<{ requestId: string }> {
    const result = await this.call('sendVerificationMessage', {
      phone_number: input.phoneNumber,
      code_length: input.codeLength,
      ttl: input.ttlSeconds,
      ...(this.config.senderUsername ? { sender_username: this.config.senderUsername } : {}),
    })
    if (!result.request_id) throw new Error('Gateway response has no request_id')
    return { requestId: result.request_id }
  }

  async checkVerification(input: {
    requestId: string
    code: string
  }): Promise<PhoneVerificationResult> {
    const result = await this.call('checkVerificationStatus', {
      request_id: input.requestId,
      code: input.code,
    })
    switch (result.verification_status?.status) {
      case 'code_valid':
        return 'valid'
      case 'code_invalid':
        return 'invalid'
      case 'code_max_attempts_exceeded':
        return 'too_many_attempts'
      case 'expired':
        return 'expired'
      default:
        throw new Error('Gateway response has no verification status')
    }
  }

  private async call(method: string, body: Record<string, unknown>): Promise<GatewayStatus> {
    const response = await this.doFetch(`${BASE_URL}${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    })
    const parsed = (await response.json().catch(() => null)) as GatewayResponse | null
    if (!response.ok || !parsed?.ok || !parsed.result)
      throw new Error(`Telegram Gateway request failed: ${parsed?.error ?? response.status}`)
    return parsed.result
  }
}
