import { describe, expect, it } from 'vitest'
import type { AuthSessionDto, WorkspaceSummaryDto, ActivatedPresetSourceDto } from '@aera/contracts'
import type { SafeRequest } from '@aera/connector-rest'
import { bootstrapDemoApi } from './bootstrap'

const login = 'acceptance@company'
const password = ' significant password spaces '
const token = 'test-only-moysklad-token'
const basic = `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`

async function fixture() {
  const requests: SafeRequest[] = []
  const verification = new Map<string, string>()
  const api = await bootstrapDemoApi({
    restTransport: async (request) => {
      requests.push(request)
      expect(request.url.origin).toBe('https://api.moysklad.ru')
      expect(request.method ?? 'GET').toBe('GET')
      expect(request.url.pathname).not.toContain('/security/token')
      const allowed =
        request.headers['authorization'] === basic ||
        request.headers['authorization'] === `Bearer ${token}`
      return {
        status: allowed ? 200 : 401,
        headers: {},
        body: request.url.pathname.endsWith('/context/employee')
          ? { accountId: '0f2c6a1e-3b4d-4e5f-8a9b-1c2d3e4f5a6b' }
          : { rows: [] },
        bytes: 0,
        durationMs: 1,
      }
    },
    verificationMailer: {
      sendVerification: async (v) => {
        verification.set(v.email, v.token)
      },
    },
  })
  const email = 'owner@moysklad-token.example'
  const registration = await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough password', displayName: 'Owner' }),
  })
  let session = (await registration.json()) as AuthSessionDto
  const call = async (path: string, body?: unknown, auth = true) => {
    const response = await api.app.request(`/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(auth ? { authorization: `Bearer ${session.accessToken}` } : {}),
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, text: await response.text() }
  }
  await call('/auth/email-verification/verify', { token: verification.get(email) })
  // Registration tokens are revoked on email verification; sign in again.
  const signedIn = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough password' }),
  })
  session = (await signedIn.json()) as AuthSessionDto
  const workspace = await call('/workspaces', {
    name: 'MoySklad token',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 3,
  })
  const id = (JSON.parse(workspace.text) as WorkspaceSummaryDto).id
  const put = async (path: string, body: unknown) => {
    const response = await api.app.request(`/v1${path}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    return { status: response.status, text: await response.text() }
  }
  return { api, call, put, id, requests }
}

describe('MoySklad connects by API token', () => {
  it('connects by token through the normal preset route and stores only the encrypted token', async () => {
    const { api, call, id, requests } = await fixture()
    const presets = JSON.parse((await call('/connector-presets')).text) as {
      presets: Array<{ id: string; accountLogin?: unknown; fields: Array<{ key: string }> }>
    }
    const moysklad = presets.presets.find((p) => p.id === 'moysklad')!
    expect(moysklad.accountLogin).toBeUndefined()
    expect(moysklad.fields.map((f) => f.key)).toContain('token')
    const attempt = await call(`/workspaces/${id}/smart-connect/attempts`, {
      providerId: 'moysklad',
      idempotencyKey: 'token_acceptance',
    })
    expect(attempt.status, attempt.text).toBe(201)
    expect(JSON.parse(attempt.text).plan.method).toBe('api_key')
    const result = await call(`/workspaces/${id}/sources/presets/moysklad`, {
      values: { token, currency: 'RUB' },
    })
    expect(result.status, result.text).toBe(201)
    expect(result.text).not.toContain(token)
    const source = JSON.parse(result.text) as ActivatedPresetSourceDto
    const repo = await api.runtime.store.forWorkspace(id)
    const connection = await repo.getConnection(source.connection.id)
    expect(connection?.config?.['auth']).toMatchObject({ kind: 'bearer' })
    expect(JSON.stringify(connection)).not.toContain(token)
    const ref = { workspaceId: id, connectionId: source.connection.id }
    expect(JSON.stringify(await api.runtime.vault.raw(repo, ref))).not.toContain(token)
    await api.syncIdle()
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((r) => r.headers['authorization'] === `Bearer ${token}`)).toBe(true)
  }, 30_000)

  it('no longer offers login/password and rejects a bad token without saving it', async () => {
    const { api, call, id } = await fixture()
    const login_ = await call(`/workspaces/${id}/sources/presets/moysklad/login`, {
      values: { login, password },
    })
    expect(login_.status).toBe(409)
    expect(login_.text).not.toContain(password)
    const rejected = await call(`/workspaces/${id}/sources/presets/moysklad`, {
      values: { token: 'wrong-token-not-real', currency: 'RUB' },
    })
    expect(rejected.status).toBe(502)
    expect(rejected.text).not.toContain('wrong-token-not-real')
    const repo = await api.runtime.store.forWorkspace(id)
    expect(await repo.listConnections()).toHaveLength(0)
  }, 30_000)

  it('moves a source connected by login/password to a token on reconnect, keeping the same source', async () => {
    const { api, call, put, id } = await fixture()
    const created = await call(`/workspaces/${id}/sources/presets/moysklad`, {
      values: { token, currency: 'RUB' },
    })
    expect(created.status, created.text).toBe(201)
    const source = JSON.parse(created.text) as ActivatedPresetSourceDto
    await api.syncIdle()
    const repo = await api.runtime.store.forWorkspace(id)
    const ref = { workspaceId: id, connectionId: source.connection.id }
    // Simulate a source made earlier by the login/password sign-in.
    const before = (await repo.getConnection(source.connection.id))!
    await repo.saveConnection({
      ...before,
      config: { ...before.config, auth: { kind: 'basic' } },
    })
    await api.runtime.vault.put(
      repo,
      { ...ref, providerKey: before.providerKey },
      { username: login, password },
      new Date().toISOString(),
    )
    const response = await put(
      `/workspaces/${id}/connections/${source.connection.id}/credentials`,
      {
        values: { token, currency: 'RUB' },
      },
    )
    const text = response.text
    expect(response.status, text).toBe(200)
    expect(text).not.toContain(token)
    const after = (await repo.getConnection(source.connection.id))!
    expect(after.id).toBe(before.id)
    expect(after.config?.['auth']).toMatchObject({ kind: 'bearer' })
    expect(await api.runtime.vault.get(repo, ref)).toEqual({ token })
  }, 30_000)
})
