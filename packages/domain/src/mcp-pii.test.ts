import { describe, expect, it } from 'vitest'
import { applyMcpPii, DEFAULT_MCP_PII_POLICY, parseMcpPiiPolicy } from './mcp-pii'

describe('MCP PII policy', () => {
  it('defaults every field to hidden and rejects unknown fields', () => {
    expect(parseMcpPiiPolicy({})).toEqual(DEFAULT_MCP_PII_POLICY)
    expect(parseMcpPiiPolicy({ email: 'mask' })).toMatchObject({ email: 'mask', phone: 'hidden' })
    expect(parseMcpPiiPolicy({ secret: 'open' })).toEqual({
      field: 'fields.secret',
      code: 'UNSUPPORTED',
    })
  })

  it('hides PII keys by default and never leaves a phone or email in free text', () => {
    const redacted = applyMcpPii(
      {
        email: 'a@b.ru',
        phone: '+79001234567',
        name: 'Иван',
        metric: 12,
        answer: 'Пишите a@b.ru или +7 900 123-45-67',
      },
      DEFAULT_MCP_PII_POLICY,
    )
    expect(redacted).toEqual({
      metric: 12,
      answer: 'Пишите или',
    })
  })

  it('masks or opens only the fields the owner turned on', () => {
    const policy = parseMcpPiiPolicy({
      email: 'mask',
      phone: 'open',
      name: 'mask',
      contactId: 'mask',
    })
    if ('field' in policy) throw new Error('parse')
    expect(
      applyMcpPii(
        {
          email: 'a@b.ru',
          phone: '+79001234567',
          name: 'Иван',
          contactId: 'ct_abcd1234',
          notes: 'secret',
        },
        policy,
      ),
    ).toEqual({
      email: '[email]',
      phone: '+79001234567',
      name: 'И***',
      contactId: '…1234',
    })
  })
})
