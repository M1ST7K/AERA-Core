import { describe, expect, it } from 'vitest'
import { ammaAgentBody, AmmaError } from './amma'

const base = {
  name: 'AERA',
  description: 'd',
  systemPrompt: 'p',
  mcp: { url: 'https://api.aera-platform.ru/v1/mcp' },
}

describe('Amma agent body', () => {
  it('defaults to streamable HTTP and sends a one-agent batch', () => {
    expect(ammaAgentBody(base)).toEqual([
      {
        name: 'AERA',
        description: 'd',
        system_prompt: 'p',
        mcp: { url: base.mcp.url, transport: 'streamable-http' },
        is_active: true,
      },
    ])
  })

  it.each([
    ['http URL', { mcp: { url: 'http://api.aera-platform.ru/v1/mcp' } }],
    ['private host', { mcp: { url: 'https://10.0.0.1/v1/mcp' } }],
    ['localhost', { mcp: { url: 'https://localhost/v1/mcp' } }],
    ['credentials in URL', { mcp: { url: 'https://u:p@api.aera-platform.ru/v1/mcp' } }],
    ['reserved header', { mcp: { url: base.mcp.url, headers: { 'X-Context': 'x' } } }],
    ['long name', { name: 'x'.repeat(256) }],
    ['empty prompt', { systemPrompt: ' ' }],
  ])('rejects %s before any request', (_label, patch) => {
    expect(() => ammaAgentBody({ ...base, ...patch } as never)).toThrow(AmmaError)
  })
})
