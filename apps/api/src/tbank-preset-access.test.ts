import { compilePreset, presetById } from '@aera/connector-presets'
import {
  DEFAULT_EGRESS_POLICY,
  validateRestDraft,
  type JsonResponse,
  type RestTransport,
  type SafeRequest,
} from '@aera/connector-rest'
import { describe, expect, it } from 'vitest'
import { verifyTBankReadableAccess } from './tbank-preset-access'

const ACCOUNT = '40702810110000000001'
const TOKEN = 'tbank-fixture-token'
const NOW = new Date('2026-11-19T12:00:00.000Z')
const options = { policy: DEFAULT_EGRESS_POLICY, now: () => NOW }

function compiled() {
  const preset = presetById('tbank')
  if (!preset) throw new Error('T-Bank preset missing')
  return compilePreset(preset, { accountNumber: ACCOUNT, token: TOKEN, currency: 'RUB' })
}

function mock(
  statementStatus: number,
  accountsStatus = 200,
  bankAccounts: unknown = [{ accountNumber: ACCOUNT }],
) {
  const calls: SafeRequest[] = []
  const transport: RestTransport = async (req): Promise<JsonResponse> => {
    calls.push(req)
    const statement = req.url.pathname.endsWith('/api/v1/statement')
    const bankAccountsCall = req.url.pathname.endsWith('/api/v4/bank-accounts')
    const status = statement ? statementStatus : bankAccountsCall ? accountsStatus : 404
    return {
      status,
      headers: {},
      body: status === 200
        ? statement
          ? { operations: [], nextCursor: null }
          : bankAccountsCall ? bankAccounts : null
        : { error: 'provider-refused' },
      bytes: 0,
      durationMs: 1,
    }
  }
  return { transport, calls }
}

describe('T-Bank T-API least-privilege read verification', () => {
  it('queries statement with the required historical from and confirmed transaction filter', async () => {
    const source = compiled()
    const { transport, calls } = mock(200)
    await expect(verifyTBankReadableAccess(source.config, source.secrets, { ...options, transport }))
      .resolves.toBe('statement')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url.pathname).toBe('/openapi/api/v1/statement')
    expect(calls[0]?.url.searchParams.get('accountNumber')).toBe(ACCOUNT)
    expect(calls[0]?.url.searchParams.get('from')).toBe('2023-06-01T00:00:00.000Z')
    expect(calls[0]?.url.searchParams.get('to')).toBe(NOW.toISOString())
    expect(calls[0]?.url.searchParams.get('operationStatus')).toBe('Transaction')
    expect(calls[0]?.headers['authorization']).toBe('Bearer ' + TOKEN)
    expect(calls[0]?.url.href).not.toContain(TOKEN)
  })

  it('uses the incremental watermark and posted-account amount', async () => {
    const source = compiled()
    const { transport, calls } = mock(200)
    const { createRestClient } = await import('@aera/connector-rest')
    const client = createRestClient({ config: source.config, now: options.now, transport })
    await client.fetchPage(source.config.resources[0]!, source.secrets, null, '2026-11-01T10:15:00.000Z')
    expect(calls[0]?.url.searchParams.getAll('from')).toEqual(['2026-11-01T10:15:00.000Z'])
    expect(source.fieldMaps['credits']).toMatchObject({
      amount: { path: 'accountAmount', unit: 'major' },
      currency: { fixed: 'RUB' },
      confirmed: { always: true },
    })
  })

  it('accepts bank-account details read rights when statement access is denied', async () => {
    const source = compiled()
    const { transport, calls } = mock(403)
    await expect(verifyTBankReadableAccess(source.config, source.secrets, { ...options, transport }))
      .resolves.toBe('accounts_only')
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/openapi/api/v1/statement',
      '/openapi/api/v4/bank-accounts',
    ])
    const draft = await validateRestDraft(
      {
        connection: {
          baseUrl: source.config.baseUrl,
          auth: source.config.auth,
          staticHeaders: source.config.staticHeaders,
          template: 'tbank',
        },
        resources: source.config.resources,
        secrets: source.secrets,
        fieldMaps: source.fieldMaps,
        statusMaps: source.statusMaps,
      },
      { ...options, transport },
    )
    // A denied statement is unknown, never converted into a confirmed zero payment.
    expect(draft.valid).toBe(true)
    expect(source.config.resources[0]?.onDenied).toBe('skip')
    expect(draft.config.resources).toHaveLength(1)
  })

  it('rejects another account even when bank-account metadata is readable', async () => {
    const source = compiled()
    const { transport } = mock(403, 200, [{ accountNumber: '40702810110000000002' }])
    await expect(verifyTBankReadableAccess(source.config, source.secrets, { ...options, transport }))
      .rejects.toMatchObject({ code: 'AUTH_SCOPE_MISSING' })
  })

  it('rejects a token with no usable read permission', async () => {
    const source = compiled()
    const { transport } = mock(403, 403)
    await expect(verifyTBankReadableAccess(source.config, source.secrets, { ...options, transport }))
      .rejects.toMatchObject({ code: 'AUTH_SCOPE_MISSING' })
  })

  it('does not mistake invalid credentials or API failures for partial access', async () => {
    const source = compiled()
    for (const status of [401, 429, 503]) {
      const { transport, calls } = mock(status)
      await expect(verifyTBankReadableAccess(source.config, source.secrets, { ...options, transport }))
        .rejects.toMatchObject({
          code: status === 401 ? 'AUTH_INVALID' : status === 429 ? 'RATE_LIMITED' : 'PROVIDER_UNAVAILABLE',
        })
      expect(calls).toHaveLength(1)
    }
  })
})
