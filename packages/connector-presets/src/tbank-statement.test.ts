import { createRestClient, validateRestDraft, type SafeRequest } from '@aera/connector-rest'
import { describe, expect, it } from 'vitest'
import { compilePreset, presetById } from './index'

const ACCOUNT = '40802810000000000000'
const TOKEN = 'tbank-test-token-not-a-live-secret'
const NOW = new Date('2026-11-19T15:00:00.000Z')

function statementPreset() {
  return compilePreset(presetById('tbank')!, {
    accountNumber: ACCOUNT,
    token: TOKEN,
    currency: 'RUB',
  })
}

describe('T-Business statement: verified incoming account credits', () => {
  it('sends required from, posted-only operation status and a scoped bearer token on first read', async () => {
    const compiled = statementPreset()
    const resource = compiled.config.resources[0]!
    const requests: SafeRequest[] = []
    const client = createRestClient({
      config: compiled.config,
      now: () => NOW,
      transport: async (request) => {
        requests.push(request)
        return {
          status: 200,
          headers: {},
          body: { operations: [], nextCursor: null },
          bytes: 0,
          durationMs: 1,
        }
      },
    })

    const firstPage = await client.fetchPage(resource, compiled.secrets, null)
    expect(firstPage.records).toEqual([])
    expect(requests).toHaveLength(1)

    const request = requests[0]!
    expect(request.method ?? 'GET').toBe('GET')
    expect(request.url.href).toMatch(/^https:\/\/business\.tbank\.ru\/openapi\/api\/v1\/statement\?/)
    expect(request.url.searchParams.get('accountNumber')).toBe(ACCOUNT)
    expect(request.url.searchParams.get('from')).toBe('2023-06-01T00:00:00.000Z')
    expect(request.url.searchParams.get('to')).toBe(NOW.toISOString())
    expect(request.url.searchParams.get('operationStatus')).toBe('Transaction')
    expect(request.url.searchParams.get('withBalances')).toBe('false')
    expect(request.url.searchParams.get('limit')).toBe('200')
    expect(request.url.href).not.toContain(TOKEN)
    expect(request.headers['authorization']).toBe(`Bearer ${TOKEN}`)

    // Payment facts must be credited ledger amounts, not amounts in a different currency.
    expect(resource.recordFilter).toEqual({ path: 'typeOfOperation', values: ['Credit'] })
    expect(compiled.fieldMaps['credits']).toMatchObject({
      amount: { path: 'accountAmount', unit: 'major' },
      currency: { fixed: 'RUB' },
      confirmed: { always: true },
    })
  })

  it('uses the incremental watermark instead of the first-read fallback', async () => {
    const compiled = statementPreset()
    const requests: SafeRequest[] = []
    const client = createRestClient({
      config: compiled.config,
      now: () => NOW,
      transport: async (request) => {
        requests.push(request)
        return { status: 200, headers: {}, body: { operations: [] }, bytes: 0, durationMs: 1 }
      },
    })
    await client.fetchPage(compiled.config.resources[0]!, compiled.secrets, null, '2026-11-01T10:15:00.000Z')
    expect(requests[0]!.url.searchParams.getAll('from')).toEqual(['2026-11-01T10:15:00.000Z'])
    expect(requests[0]!.url.searchParams.get('operationStatus')).toBe('Transaction')
  })

  it('preserves the T-Business 403 as missing provider permissions, never as an empty statement', async () => {
    const compiled = statementPreset()
    const attempt = validateRestDraft(
      {
        connection: { baseUrl: compiled.config.baseUrl, auth: compiled.config.auth },
        resources: compiled.config.resources,
        secrets: compiled.secrets,
        fieldMaps: compiled.fieldMaps,
        statusMaps: compiled.statusMaps,
      },
      {
        now: () => NOW,
        transport: async () => ({
          status: 403,
          headers: {},
          body: { error: 'AccessDenied' },
          bytes: 0,
          durationMs: 1,
        }),
      },
    )
    await expect(attempt).rejects.toMatchObject({
      errors: { 'resources.credits': 'AUTH_SCOPE_MISSING' },
    })
  })
})
