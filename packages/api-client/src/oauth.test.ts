import { describe, expect, it } from 'vitest'
import { createOAuthCompletionClient } from './oauth'

describe('generic OAuth completion client', () => {
  it('posts an authenticated completion request to the selected provider', async () => {
    let requestedUrl = ''
    let requestedAuthorization = ''
    const client = createOAuthCompletionClient({
      baseUrl: 'https://api.aera.test/v1',
      getToken: () => 'access-token',
      fetch: async (input, init) => {
        requestedUrl = String(input)
        requestedAuthorization = new Headers(init?.headers).get('authorization') ?? ''
        return new Response(
          JSON.stringify({
            workspaceId: 'ws_1',
            source: { id: 'conn_1', providerKey: 'rest-api', displayName: 'Yandex Direct' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const result = await client.completeOAuthSource('yandex-direct', {
      code: 'code',
      state: 'state',
      nonce: 'nonce',
    })

    expect(requestedUrl).toBe('https://api.aera.test/v1/sources/oauth/yandex-direct/complete')
    expect(requestedAuthorization).toBe('Bearer access-token')
    expect(result.workspaceId).toBe('ws_1')
  })
})
