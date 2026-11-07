import { describe, expect, it } from 'vitest'
import type { AuthSessionDto, WorkspaceSummaryDto, ActivatedPresetSourceDto } from '@aera/contracts'
import type { SafeRequest } from '@aera/connector-rest'
import { bootstrapDemoApi } from './bootstrap'

const login = 'acceptance@company'
const password = ' significant password spaces '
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
        request.headers['authorization'] === 'Bearer legacy-token'
      return {
        status: allowed ? 200 : 401,
        headers: {},
        body: { rows: [] },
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
  const email = 'owner@account-login.example'
  const registration = await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough password', displayName: 'Owner' }),
  })
  const session = (await registration.json()) as AuthSessionDto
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
  const workspace = await call('/workspaces', {
    name: 'Account login',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 3,
  })
  const id = (JSON.parse(workspace.text) as WorkspaceSummaryDto).id
  return { api, call, id, requests }
}

describe('automatic account connection', () => {
  it('probes, encrypts and enqueues initial sync without creating/revoking a provider token', async () => {
    const { api, call, id, requests } = await fixture()
    const attempt = await call(`/workspaces/${id}/smart-connect/attempts`, {
      providerId: 'moysklad',
      idempotencyKey: 'login_acceptance',
    })
    expect(attempt.status).toBe(201)
    const attempted = JSON.parse(attempt.text)
    expect(attempted.plan.method).toBe('account_login')
    expect(attempted.attempt.state).toBe('WAITING_PROVIDER_AUTH')
    const result = await call(`/workspaces/${id}/sources/presets/moysklad/login`, {
      values: { login, password },
    })
    expect(result.status, result.text).toBe(201)
    const source = JSON.parse(result.text) as ActivatedPresetSourceDto
    expect(source.jobId).toBeTruthy()
    expect(source.webhook).toBeNull()
    expect(result.text).not.toContain(login)
    expect(result.text).not.toContain(password)
    const repo = await api.runtime.store.forWorkspace(id)
    const connection = await repo.getConnection(source.connection.id)
    expect(connection?.config?.['auth']).toMatchObject({ kind: 'basic' })
    expect(JSON.stringify(connection)).not.toContain(password)
    const ref = { workspaceId: id, connectionId: source.connection.id }
    expect(await api.runtime.vault.get(repo, ref)).toEqual({ username: login, password })
    expect(JSON.stringify(await api.runtime.vault.raw(repo, ref))).not.toContain(password)
    const linked = await call(
      `/workspaces/${id}/smart-connect/attempts/${attempted.attempt.id}/link`,
      { connectionId: source.connection.id },
    )
    expect(linked.status, linked.text).toBe(200)
    await api.syncIdle()
    const health = await call(`/workspaces/${id}/connections/${source.connection.id}/health`)
    expect(JSON.parse(health.text).lifecycle).toBe('CONNECTED')
    expect(requests.length).toBeGreaterThan(0)
    const legacy = await call(`/workspaces/${id}/sources/presets/moysklad`, {
      values: { token: 'legacy-token' },
    })
    expect(legacy.status, legacy.text).toBe(201)
    await api.syncIdle()
  }, 30_000)

  it('fails without exposing credentials, refuses unsupported providers and enforces workspace access', async () => {
    const { api, call, id, requests } = await fixture()
    const path = `/workspaces/${id}/sources/presets/moysklad/login`
    expect((await call(path, { values: { login, password } }, false)).status).toBe(401)
    expect(
      (
        await call('/workspaces/ws_other/sources/presets/moysklad/login', {
          values: { login, password },
        })
      ).status,
    ).not.toBe(201)
    expect(requests).toHaveLength(0)
    const empty = await call(path, { values: { login } })
    expect(empty.status).toBe(422)
    expect(requests).toHaveLength(0)
    const unsupported = await call(`/workspaces/${id}/sources/presets/hubspot/login`, {
      values: { login, password },
    })
    expect(unsupported.status).toBe(409)
    const rejected = await call(path, { values: { login, password: 'incorrect-password' } })
    expect(rejected.status).toBe(502)
    expect(rejected.text).not.toContain(login)
    expect(rejected.text).not.toContain('incorrect-password')
    const repo = await api.runtime.store.forWorkspace(id)
    expect(await repo.listConnections()).toHaveLength(0)
  }, 30_000)
})
