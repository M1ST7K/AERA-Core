import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_EGRESS_POLICY,
  parseRestConfig,
  type RestTransport,
} from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import {
  ASK_REST_NATIVE_CONFIRMATION,
  projectAskRestResourceResult,
  readAskRestResource,
  safeAskRestResource,
  validAskRestResourceArgs,
  validAskRestResourceConsent,
} from './ask-aera-source-native'

const NOW = new Date('2026-11-09T16:00:00.000Z')
const args = {
  connectionId: 'conn_1', resourceKey: 'orders',
  fields: ['name', 'amount'], page: 0,
}
function source(name: string, opts: { method?: 'GET' | 'POST'; path?: string } = {}) {
  const resource = {
    key: 'orders', entityType: 'order',
    path: opts.path ?? '/orders',
    idPath: 'id',
    responseRoot: 'rows',
    pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
    pageSize: 25,
    ...(opts.method ? { method: opts.method } : {}),
  }
  const parsed = parseRestConfig({
    baseUrl: name === 'shopify' ? 'https://api.shopify.com' :
      'https://api.moysklad.ru/api/remap/1.2',
    auth: { kind: 'bearer' },
    template: name,
    resources: [resource],
  })
  if (!parsed.ok) throw new Error('fixture REST config invalid')
  return {
    id: 'conn_1', workspaceId: 'ws_owner',
    providerKey: 'rest-api', providerVersion: '1',
    displayName: 'Provider with private records',
    health: { status: 'healthy' },
    config: parsed.value, capabilities: { orders: true },
  } as unknown as Connection
}
function setup(options: {
  config?: Connection
  consent?: boolean
  revokeDuringRequest?: boolean
  auditAllowed?: boolean
  actorAllowed?: boolean
  status?: number
  rows?: unknown[]
} = {}) {
  let grantChecks = 0
  const grant = {
    workspaceId: 'ws_owner', connectionId: 'conn_1',
    resourceKey: 'orders', fields: ['name', 'amount'],
    revision: 'approved_revision', configDigest: 'sha256_immutable',
    approvedAt: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + 1_800_000).toISOString(),
    purpose: 'first_party_answer' as const,
  }
  const grantSummary = vi.fn(async () => {
    grantChecks++
    return options.consent === false ||
      (options.revokeDuringRequest && grantChecks === 2) ? null : grant
  })
  const auditRead = vi.fn(async () => options.auditAllowed !== false)
  const actorCanRead = vi.fn(async () => options.actorAllowed !== false)
  const get = vi.fn(async () => ({ token: 'PROVIDER_PRIVATE_ACCESS_TOKEN' }))
  const transport: RestTransport = vi.fn(async () => ({
    status: options.status ?? 200,
    headers: options.status === 429 ? { 'retry-after': '7' } : {},
    body: options.status && options.status !== 200 ? null : {
      rows: options.rows ?? [{
        id: '1', name: 'Authorized first-party field',
        amount: 300, token: 'PROVIDER_PRIVATE_ACCESS_TOKEN',
        client: { email: 'PRIVATE_PERSON@EXAMPLE.TEST' },
      }],
    },
    bytes: 200, durationMs: 10,
  }))
  const repo = {
    workspaceId: 'ws_owner',
    getConnection: async (id: string) => id === 'conn_1'
      ? options.config ?? source('shopify') : null,
  } as unknown as WorkspaceRepository
  const runtime = {
    vault: { get },
  } as unknown as IntegrationRuntime
  return {
    repo, get, grantSummary, auditRead, actorCanRead, transport,
    deps: {
      runtime,
      policy: DEFAULT_EGRESS_POLICY,
      now: () => NOW,
      transport,
      grantStore: { grantSummary, auditRead, actorCanRead },
    },
  }
}

describe('Provider-neutral first-party REST-native Ask reader', () => {
  it('accepts field names across provider schemas but never secrets, PII, paths or writes', () => {
    expect(validAskRestResourceArgs(args)).toBe(true)
    expect(validAskRestResourceArgs({ ...args, fields: ['СуммаДокумента'] })).toBe(true)
    expect(validAskRestResourceArgs({ ...args, fields: ['name', 'amount', 'amount'] })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, fields: ['token'] })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, fields: ['password'] })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, fields: ['email'] })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, fields: ['client.email'] })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, resourceKey: '../orders' })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, url: 'https://evil.test' })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, sql: 'SELECT *' })).toBe(false)
    expect(validAskRestResourceArgs({ ...args, page: 10001 })).toBe(false)
    const approved = {
      connectionId: 'conn_1', resourceKey: 'orders',
      fields: ['name', 'amount'], expiresAt: '2026-11-10T12:00:00.000Z',
      confirmation: ASK_REST_NATIVE_CONFIRMATION,
    }
    expect(validAskRestResourceConsent(approved)).toBe(true)
    expect(validAskRestResourceConsent({
      ...approved, confirmation: 'yes',
    })).toBe(false)
    expect(validAskRestResourceConsent({
      ...approved, purpose: 'model_disclosure',
    })).toBe(false)
    const config = source('shopify')
    const saved = parseRestConfig(config.config)
    if (!saved.ok) throw new Error('saved source became invalid')
    expect(safeAskRestResource(saved.value.resources[0]!)).toBe(true)
    expect(safeAskRestResource({
      ...saved.value.resources[0]!, method: 'POST',
    })).toBe(false)
    expect(safeAskRestResource({
      ...saved.value.resources[0]!, path: '/orders/delete',
    })).toBe(false)
  })

  it.each(['shopify', 'moysklad'])(
    'reads safe first-party fields from different REST providers (%s)', async (provider) => {
      const t = setup({ config: source(provider) })
      const actual = await readAskRestResource({
        repo: t.repo, actorId: 'owner_1', args, deps: t.deps,
      })
      expect(actual).toMatchObject({
        providerKey: 'rest-api', workspaceId: 'ws_owner',
        connectionId: 'conn_1', resourceKey: 'orders',
        state: 'unverified', returnedRows: 1,
        sourceCompletenessVerified: false,
        providerTokenScopesVerified: false,
        modelDisclosureAllowed: false,
        rawDocumentsReturned: false,
      })
      expect(actual.rows).toEqual([{
        fields: { name: 'Authorized first-party field', amount: 300 },
      }])
      expect(JSON.stringify(actual)).not.toMatch(
        /PROVIDER_PRIVATE_ACCESS_TOKEN|PRIVATE_PERSON|client.email|client":|token":/,
      )
      expect(t.grantSummary).toHaveBeenCalledTimes(2)
      expect(t.auditRead).toHaveBeenCalledTimes(1)
      expect(t.auditRead).toHaveBeenCalledWith({
        workspaceId: 'ws_owner', connectionId: 'conn_1',
        resourceKey: 'orders', actorId: 'owner_1',
        revision: 'approved_revision', configDigest: 'sha256_immutable',
        requestedFields: ['name', 'amount'], returnedRows: 1,
      })
      expect(t.get).toHaveBeenCalledTimes(1)
      expect(t.transport).toHaveBeenCalledTimes(1)
    },
  )

  it('rejects an unrelated actor before touching vault or provider transport', async () => {
    const t = setup({ actorAllowed: false })
    const result = await readAskRestResource({
      repo: t.repo, actorId: 'member_1', args, deps: t.deps,
    })
    expect(result.state).toBe('not_consented')
    expect(result.reason).toBe('OWNER_PERMISSION_REQUIRED')
    expect(result.rows).toEqual([])
    expect(t.grantSummary).not.toHaveBeenCalled()
    expect(t.get).not.toHaveBeenCalled()
    expect(t.transport).not.toHaveBeenCalled()
    expect(t.auditRead).not.toHaveBeenCalled()
  })

  it('rejects before unlocking any credentials without a current owner field grant', async () => {
    const t = setup({ consent: false })
    const result = await readAskRestResource({
      repo: t.repo, actorId: 'owner_1', args, deps: t.deps,
    })
    expect(result.state).toBe('not_consented')
    expect(t.get).not.toHaveBeenCalled()
    expect(t.transport).not.toHaveBeenCalled()
  })

  it('fails closed after a mid-read grant revocation, discarding fetched provider rows', async () => {
    const t = setup({ revokeDuringRequest: true })
    const result = await readAskRestResource({
      repo: t.repo, actorId: 'owner_1', args, deps: t.deps,
    })
    expect(result.state).toBe('not_consented')
    expect(result.rows).toEqual([])
    expect(t.auditRead).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('Authorized first-party field')
  })


  it('suppresses all fetched fields if the durable read audit is rejected', async () => {
    const t = setup({ auditAllowed: false })
    const result = await readAskRestResource({
      repo: t.repo, actorId: 'owner_1', args, deps: t.deps,
    })
    expect(result.state).toBe('not_consented')
    expect(result.rows).toEqual([])
    expect(result.returnedRows).toBe(0)
    expect(t.transport).toHaveBeenCalledTimes(1)
    expect(t.auditRead).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(result)).not.toContain('Authorized first-party field')
  })

  it('does not misreport 403 and 429 as empty provider data', async () => {
    for (const [code, state] of [[403, 'permission_denied'], [429, 'rate_limited']] as const) {
      const t = setup({ status: code })
      const result = await readAskRestResource({
        repo: t.repo, actorId: 'owner_1', args, deps: t.deps,
      })
      expect(result.state).toBe(state)
      expect(result.rows).toEqual([])
      expect(result.sourceCompletenessVerified).toBe(false)
    }
  })

  it('refuses provider pages exceeding the fixed safe bound rather than silently skipping rows', async () => {
    const t = setup({
      rows: Array.from({ length: 30 }, (_, i) => ({
        id: String(i), name: 'user-visible-' + String(i), amount: i,
      })),
    })
    const result = await readAskRestResource({
      repo: t.repo, actorId: 'owner_1', args, deps: t.deps,
    })
    expect(result.reason).toBe('PROVIDER_PAGE_EXCEEDS_SAFE_LIMIT')
    expect(result.rows).toEqual([])
    expect(result.sourceCompletenessVerified).toBe(false)
  })

  it('independently removes extra fields from a malicious adapter return value', () => {
    const raw = {
      workspaceId: 'ws_owner', connectionId: 'conn_1',
      resourceKey: 'orders', providerKey: 'rest-api' as const,
      provenance: 'live_declared_rest_resource' as const,
      state: 'unverified' as const, reason: 'LIVE_PAGE_READ_NO_SOURCE_COMPLETENESS_PROOF',
      fetchedAt: NOW.toISOString(), returnedRows: 1, nextPage: null,
      rows: [{ fields: {
        name: 'Allowed', amount: 5,
        token: 'SECRET_TOKEN',
        nested: { private: 'PRIVATE_EMAIL' },
      }, credentials: 'PRIVATE_CREDENTIALS' }],
      hiddenProviderResponse: { token: 'SECRET_TOKEN' },
      fieldPresenceVerified: false as const,
      sourceCompletenessVerified: false as const,
      providerTokenScopesVerified: false as const,
      modelDisclosureAllowed: false as const,
      rawDocumentsReturned: false as const,
    }
    const projected = projectAskRestResourceResult(raw as never, 'ws_owner', args)
    expect(projected.rows).toEqual([{ fields: { name: 'Allowed', amount: 5 } }])
    expect(JSON.stringify(projected)).not.toMatch(
      /SECRET_TOKEN|PRIVATE_EMAIL|PRIVATE_CREDENTIALS|hiddenProviderResponse/,
    )
    expect(() => projectAskRestResourceResult({
      ...raw, workspaceId: 'foreign',
    } as never, 'ws_owner', args)).toThrow('ASK_REST_RESULT_SCOPE_VIOLATION')
  })
})
