import { describe, expect, it } from 'vitest'
import { loadMaxRuntimeConfig } from './max-config'
import { MaxClient } from './max'

const config = {
  botToken: 'x'.repeat(32),
  botUsername: 'aera_test_bot',
  webhookSecret: 'secret-123',
  publicBaseUrl: 'https://aera.example',
}

function response(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('MAX runtime config', () => {
  it('is disabled when all MAX variables are absent', () => {
    expect(loadMaxRuntimeConfig({}, true)).toBeUndefined()
  })

  it('fails closed on partial config', () => {
    expect(() => loadMaxRuntimeConfig({ AERA_MAX_BOT_TOKEN: 'x'.repeat(32) }, true)).toThrow()
  })

  it('requires an exact HTTPS origin in production', () => {
    expect(() =>
      loadMaxRuntimeConfig(
        {
          AERA_MAX_BOT_TOKEN: 'x'.repeat(32),
          AERA_MAX_BOT_USERNAME: 'aera_bot',
          AERA_MAX_WEBHOOK_SECRET: 'secret-123',
          AERA_MAX_PUBLIC_BASE_URL: 'http://aera.example',
        },
        true,
      ),
    ).toThrow(/HTTPS/)
  })
})

describe('MAX delivery outcome', () => {
  it('uses Authorization header and returns provider message id on acceptance', async () => {
    let authorization = ''
    const client = new MaxClient(config, async (_input, init) => {
      authorization = new Headers(init?.headers).get('authorization') ?? ''
      return response(200, { message: { body: { mid: 'mid-1' } } })
    })
    await expect(client.sendText('123', 'hello')).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'mid-1',
    })
    expect(authorization).toBe(config.botToken)
  })

  it('retries explicit rate limiting only', async () => {
    const client = new MaxClient(config, async () => response(429, {}))
    await expect(client.sendText('123', 'hello')).resolves.toEqual({
      kind: 'retryable',
      code: 'RATE_LIMITED',
    })
  })

  it('does not blindly retry server or network ambiguity', async () => {
    const server = new MaxClient(config, async () => response(500, {}))
    await expect(server.sendText('123', 'hello')).resolves.toEqual({
      kind: 'unknown',
      code: 'HTTP_500',
    })
    const network = new MaxClient(config, async () => {
      throw new Error('socket reset')
    })
    await expect(network.sendText('123', 'hello')).resolves.toEqual({
      kind: 'unknown',
      code: 'NETWORK_OUTCOME_UNKNOWN',
    })
  })

  it('treats a malformed success without mid as unknown', async () => {
    const client = new MaxClient(config, async () => response(200, { message: { body: {} } }))
    await expect(client.sendText('123', 'hello')).resolves.toEqual({
      kind: 'unknown',
      code: 'PROVIDER_MESSAGE_ID_MISSING',
    })
  })
})

describe('MAX webhook subscription', () => {
  it('registers private-message events with a secret on the HTTPS callback', async () => {
    let body: Record<string, unknown> = {}
    const client = new MaxClient(config, async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return response(200, { success: true })
    })
    await expect(client.configureWebhook()).resolves.toBeUndefined()
    expect(body['url']).toBe('https://aera.example/v1/max/webhook')
    expect(body['update_types']).toContain('message_created')
    expect(body['secret']).toBe(config.webhookSecret)
  })
})


describe('MAX command menu', () => {
  it('publishes supported commands using the official PATCH endpoint', async () => {
    let uri = ''
    let method = ''
    let body: { commands?: Array<{ name: string }> } = {}
    const client = new MaxClient(config, async (input, init) => {
      uri = String(input)
      method = init?.method ?? ''
      body = JSON.parse(String(init?.body)) as typeof body
      return response(200, { commands: body.commands })
    })
    await expect(client.configureCommands()).resolves.toBeUndefined()
    expect(uri).toBe('https://platform-api2.max.ru/me/commands')
    expect(method).toBe('PATCH')
    expect(body.commands?.map((item) => item.name)).toContain('summary')
    expect(body.commands?.map((item) => item.name)).toContain('sources')
  })
})
