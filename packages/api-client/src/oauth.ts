import type {
  ApiErrorDto,
  OAuthCompleteRequestDto,
  OAuthCompletedDto,
  OAuthProviderIdDto,
} from '@aera/contracts'

export type CompletableOAuthProvider = Exclude<OAuthProviderIdDto, 'google-analytics'>

export type OAuthCompletionClientOptions = {
  baseUrl: string
  getToken: () => string | null
  fetch?: typeof fetch
  timeoutMs?: number
  client?: string
}

export class OAuthCompletionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly messageKey: string,
    readonly fields: Record<string, string> = {},
  ) {
    super(`${status} ${code}`)
    this.name = 'OAuthCompletionError'
  }
}

/**
 * Typed completion surface for generic OAuth providers. Google Analytics intentionally uses its
 * staged discover/select flow and is excluded at the type level.
 */
export function createOAuthCompletionClient(options: OAuthCompletionClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const base = options.baseUrl.replace(/\/$/, '')

  return {
    async completeOAuthSource(
      provider: CompletableOAuthProvider,
      body: OAuthCompleteRequestDto,
    ): Promise<OAuthCompletedDto> {
      const token = options.getToken()
      if (!token) throw new OAuthCompletionError(401, 'AUTH_REQUIRED', 'errors.unauthorized')
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
      try {
        const response = await doFetch(
          `${base}/sources/oauth/${encodeURIComponent(provider)}/complete`,
          {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
              ...(options.client ? { 'x-aera-client': options.client } : {}),
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          },
        )
        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as ApiErrorDto | null
          throw new OAuthCompletionError(
            response.status,
            payload?.error.code ?? 'HTTP_ERROR',
            payload?.error.messageKey ?? 'errors.generic',
            payload?.error.fields ?? {},
          )
        }
        return (await response.json()) as OAuthCompletedDto
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
