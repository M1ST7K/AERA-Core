import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { MoyskladVendorTokenCipher, type VendorAtomicTransaction } from '@aera/db'
import {
  registerMoyskladVendorIngress,
  type MoyskladVendorIngressStore,
} from './moysklad-vendor-ingress'
import type { Env } from './http'

const appId = '146d9605-e646-489c-b8c0-403a341a396d'
const account = '00000000-0000-4000-8000-000000000003'
const config = {
  appId,
  appUid: 'aera.aera',
  secretKey: 'test-only-credential-1234567890abcdef-0123456789',
}
const NOW = new Date('2026-11-13T12:00:00.000Z')
const seconds = Math.floor(NOW.getTime() / 1000)
const token = 'fixture-customer-JSON-API-token-only'
const payload = {
  appUid: config.appUid,
  cause: 'Install',
  access: [
    {
      resource: 'https://api.moysklad.ru/api/remap/1.2',
      scope: ['custom'],
      permissions: { supply: { view: 'ALL' }, viewDashboard: true },
      access_token: token,
    },
  ],
}

function sign(jti: string, secret = config.secretKey) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify({ iat: seconds, exp: seconds + 180, jti })).toString(
    'base64url',
  )
  const base = header + '.' + body
  return base + '.' + createHmac('sha256', secret).update(base).digest('base64url')
}

function setup() {
  const states = new Map<
    string,
    {
      appId: string
      accountId: string
      phase: 'PENDING_OWNER_CLAIM' | 'CLAIMING' | 'ACTIVE' | 'SUSPENDED' | 'UNINSTALLED'
      workspaceId: string | null
      tokens?: readonly string[]
    }
  >()
  const jtis = new Set<string>()
  const requestIds = new Map<string, { fingerprint: string; status: string }>()
  const store: MoyskladVendorIngressStore = {
    async atomic<T>(work: (transaction: VendorAtomicTransaction) => Promise<T>): Promise<T> {
      // Simulate the single PostgreSQL atomic replay + lifecycle transaction.
      const pendingJtis = new Set(jtis)
      const pendingRequests = new Map(requestIds)
      const pendingStates = new Map(states)
      const tx: VendorAtomicTransaction = {
        async consumeUniqueJti(jti) {
          if (pendingJtis.has(jti)) return false
          pendingJtis.add(jti)
          return true
        },
        async getCommittedRequest(requestId) {
          return pendingRequests.get(requestId) ?? null
        },
        async recordCommittedRequest(requestId, fingerprint, status) {
          if (pendingRequests.has(requestId)) return false
          pendingRequests.set(requestId, { fingerprint, status })
          return true
        },
        async get(appId, accountId) {
          const stored = pendingStates.get(appId + ':' + accountId)
          if (!stored) return null
          return {
            appId: stored.appId,
            accountId: stored.accountId,
            phase: stored.phase,
            workspaceId: stored.workspaceId,
          }
        },
        async write(state, tokens) {
          pendingStates.set(state.appId + ':' + state.accountId, { ...state, ...(tokens === undefined ? {} : { tokens }) })
        },
      }
      const result = await work(tx)
      jtis.clear()
      for (const jti of pendingJtis) jtis.add(jti)
      requestIds.clear()
      for (const [id, result] of pendingRequests) requestIds.set(id, result)
      states.clear()
      for (const [key, state] of pendingStates) states.set(key, state)
      return result
    },
  }
  const app = new Hono<Env>().basePath('/v1')
  registerMoyskladVendorIngress(app, { config, store, now: () => NOW })
  const uri = `/v1/api/moysklad/vendor/1.0/apps/${appId}/${account}`
  const request = (
    cause: string,
    jti: string,
    opts: {
      method?: 'PUT' | 'DELETE'
      fields?: Record<string, unknown>
      jwt?: string
      requestId?: string
      officialHeader?: boolean
      contentType?: string
    } = {},
  ) =>
    app.request(uri, {
      method: opts.method ?? 'PUT',
      headers: {
        authorization: opts.jwt ?? 'Bearer ' + sign(jti),
        'content-type': opts.contentType ?? 'application/json',
        [opts.officialHeader ? 'X_Lognex_RequestId' : 'x-lognex-requestid']: opts.requestId ?? 'req-' + jti,
      },
      body: JSON.stringify(opts.fields ?? { ...payload, cause }),
    })
  return { app, request, states, jtis }
}

describe('MoySklad official Vendor install ingress', () => {
  it('accepts a signed install once, returns SettingsRequired and never exposes the token', async () => {
    const { request, states } = setup()
    const accepted = await request('Install', 'install-1', { requestId: 'req-00000001' })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ status: 'SettingsRequired' })
    expect(states.get(appId + ':' + account)).toMatchObject({
      phase: 'PENDING_OWNER_CLAIM',
      workspaceId: null,
    })
    const duplicate = await request('Install', 'install-1', { requestId: 'req-00000001' })
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ status: 'SettingsRequired' })
    expect(states.get(appId + ':' + account)).toMatchObject({ phase: 'PENDING_OWNER_CLAIM' })
  })

  it('rejects incorrect JWT and never consumes its one-time id', async () => {
    const { request, jtis } = setup()
    const wrongKey = await request('Install', 'same-jti', {
      jwt: 'Bearer ' + sign('same-jti', 'wrong-secret'),
    })
    expect(wrongKey.status).toBe(401)
    expect(jtis.size).toBe(0)
    expect((await request('Install', 'same-jti')).status).toBe(200)
  })

  it('does not persist any event or replay marker when permissions are elevated', async () => {
    const { request, jtis, states } = setup()
    const bad = {
      ...payload,
      access: [{ ...payload.access[0], permissions: { supply: { view: 'ALL', update: 'ALL' } } }],
    }
    const rejected = await request('Install', 'bad-permission', { fields: bad })
    expect(rejected.status).toBe(422)
    expect(jtis.size).toBe(0)
    expect(states.size).toBe(0)
  })

  it('replays identical signed retries but refuses a changed grant or forged signature', async () => {
    const { request, states } = setup()
    const requestId = 'vendor-request-99'
    expect((await request('Install', 'jwt-first', { requestId, officialHeader: true })).status)
      .toBe(200)
    // Retry can reuse the original JTI or be freshly signed: neither is a new install.
    expect((await request('Install', 'jwt-first', { requestId, officialHeader: true })).status)
      .toBe(200)
    expect((await request('Install', 'jwt-second', { requestId, officialHeader: true })).status)
      .toBe(200)
    expect((await request('Install', 'jwt-forged', {
      requestId, jwt: 'Bearer ' + sign('jwt-forged', 'untrusted-secret'),
    })).status).toBe(401)
    expect((await request('Resume', 'jwt-other', {
      requestId, officialHeader: true,
    })).status).toBe(409)
    expect((await request('Install', 'jwt-modified', {
      requestId, fields: { ...payload, access: [
        { ...payload.access[0], access_token: 'different-signed-token' },
      ] },
    })).status).toBe(409)
    expect(states.get(appId + ':' + account)?.phase).toBe('PENDING_OWNER_CLAIM')
  })

  it('returns original 204 to repeated official DELETE without resurrecting revoked accounts', async () => {
    const { request, states } = setup()
    const opts = { method: 'DELETE' as const,
      requestId: 'vendor-delete-immutable', officialHeader: true,
      fields: { appUid: config.appUid, cause: 'Uninstall' } }
    expect((await request('Uninstall', 'once', opts)).status).toBe(204)
    expect((await request('Uninstall', 'once', opts)).status).toBe(204)
    expect(states.size).toBe(0)
  })

  it('suspend and uninstall erase claim state and respond with provider 204', async () => {
    const { request, states } = setup()
    expect((await request('Install', 'jwt-install')).status).toBe(200)
    expect(
      (
        await request('Suspend', 'jwt-suspend', {
          method: 'DELETE',
          fields: { appUid: config.appUid, cause: 'Suspend' },
        })
      ).status,
    ).toBe(204)
    expect(states.get(appId + ':' + account)).toMatchObject({
      phase: 'SUSPENDED',
      workspaceId: null,
    })
    expect((await request('Resume', 'jwt-resume')).status).toBe(200)
    expect(states.get(appId + ':' + account)).toMatchObject({ phase: 'PENDING_OWNER_CLAIM' })
    expect(
      (
        await request('Uninstall', 'jwt-uninstall', {
          method: 'DELETE',
          fields: { appUid: config.appUid, cause: 'Uninstall' },
        })
      ).status,
    ).toBe(204)
    expect(states.get(appId + ':' + account)).toMatchObject({
      phase: 'UNINSTALLED',
      workspaceId: null,
    })
  })

  it('registers the provider-defined Vendor suffix, not the former short alias', async () => {
    const { app } = setup()
    const old = await app.request(`/v1/vendor/moysklad/apps/${appId}/${account}`, {
      method: 'PUT', headers: { authorization: 'Bearer ' + sign('legacy-path'), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    expect(old.status).toBe(404)
  })

  it('fails closed when the official retry ID is stripped by a proxy', async () => {
    const { app } = setup()
    const noId = await app.request(
      `/v1/api/moysklad/vendor/1.0/apps/${appId}/${account}`, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + sign('no-id'), 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    expect(noId.status).toBe(400)
    expect(await noId.json()).toMatchObject({ error: { code: 'VENDOR_REQUEST_ID_INVALID' } })
  })

  it('enforces JSON and 32 KiB ingress limits, never trusting a foreign application URL', async () => {
    const { app, request } = setup()
    expect((await request('Install', 'bad-content', { contentType: 'text/plain' })).status).toBe(
      400,
    )
    const oversized = await app.request(`/v1/api/moysklad/vendor/1.0/apps/${appId}/${account}`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + sign('oversized'), 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, extra: randomBytes(33_000).toString('hex') }),
    })
    expect(oversized.status).toBe(413)
    const foreign = await app.request(
      '/v1/api/moysklad/vendor/1.0/apps/00000000-0000-4000-8000-000000000001/' + account,
      {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + sign('foreign'), 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    expect(foreign.status).toBe(404)
  })

  it('accepts signed repeated DELETE and missing installations idempotently without restoring a grant', async () => {
    const { request, states } = setup()
    const unknown = await request('Uninstall', 'uninstalled-before-install', {
      method: 'DELETE',
      fields: { appUid: config.appUid, cause: 'Uninstall' },
    })
    expect(unknown.status).toBe(204)
    expect(states.size).toBe(0)
    expect((await request('Install', 'fresh-install')).status).toBe(200)
    for (const jti of ['suspend-1', 'suspend-2']) {
      const result = await request('Suspend', jti, {
        method: 'DELETE',
        fields: { appUid: config.appUid, cause: 'Suspend' },
      })
      expect(result.status).toBe(204)
    }
    const deleteOne = await request('Uninstall', 'uninstall-first', {
      method: 'DELETE',
      fields: { appUid: config.appUid, cause: 'Uninstall' },
    })
    const deleteAgain = await request('Uninstall', 'uninstall-second', {
      method: 'DELETE',
      fields: { appUid: config.appUid, cause: 'Uninstall' },
    })
    expect(deleteOne.status).toBe(204)
    expect(deleteAgain.status).toBe(204)
    expect(states.get(appId + ':' + account)).toMatchObject({
      phase: 'UNINSTALLED',
      workspaceId: null,
    })
  })

  it('uses independent AES-256-GCM sealing with app/account associated data', () => {
    const c = new MoyskladVendorTokenCipher(Buffer.alloc(32, 31).toString('base64'))
    const cipher = c.seal(appId, account, token)
    expect(cipher).not.toContain(token)
    expect(c.open(appId, account, cipher)).toBe(token)
    expect(() => c.open(appId, '00000000-0000-4000-8000-000000000004', cipher)).toThrow()
    expect(() => c.open(appId, account, cipher.slice(0, -3) + 'abc')).toThrow()
  })
})
