import { generateKeyPairSync, sign } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { registerPlatformRoutes } from './platform'
import type { ProfileDirectory } from './team'

const NOW = '2026-10-23T12:00:00.000Z'

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'UTC',
    locale: 'ru',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

const profiles = {
  getUser: async (id: string) =>
    id === 'owner' || id === 'member'
      ? { id, email: `${id}@example.com`, displayName: id, disabled: false }
      : undefined,
  findUserByEmail: async () => undefined,
  emailRegistered: async () => false,
  updateDisplayName: async () => undefined,
} as unknown as ProfileDirectory

function appFor(store: MemoryTenantStore, userId: string) {
  const auth = {
    resolveAccess: async () => ({ userId, sessionId: 'ses' }),
    issueSession: async () => ({
      accessToken: 'aat_test',
      accessExpiresAt: NOW,
      refreshToken: 'art_test',
      refreshExpiresAt: NOW,
    }),
  } as unknown as AuthService
  const runtime = { store } as unknown as IntegrationRuntime
  const app = createApp({
    runtime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => new Date(NOW),
  })
  registerPlatformRoutes(app, { auth, store, profiles, now: () => new Date(NOW) })
  return app
}

async function call(app: ReturnType<typeof appFor>, path: string, init?: RequestInit) {
  return app.request(`http://aera.test/v1${path}`, {
    ...init,
    headers: {
      authorization: 'Bearer test',
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
}

describe('platform routes', () => {
  it('denies a member without a grant and allows the same member after a permission set', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_platform'), 'owner')
    await store.addMembership({
      workspaceId: 'ws_platform',
      userId: 'member',
      role: 'member',
      status: 'active',
    })
    const owner = appFor(store, 'owner')
    const member = appFor(store, 'member')
    const denied = await call(member, '/workspaces/ws_platform/custom-objects')
    expect(denied.status).toBe(403)
    const deniedBody = (await denied.json()) as {
      error: { fields: { requiredPermission: string } }
    }
    expect(deniedBody.error.fields.requiredPermission).toBe('platform.objects.read')

    const created = await call(owner, '/workspaces/ws_platform/permission-sets', {
      method: 'POST',
      body: JSON.stringify({ name: 'Readers', permissions: ['platform.objects.read'] }),
    })
    expect(created.status).toBe(201)
    const set = (await created.json()) as { id: string }
    const assigned = await call(
      owner,
      `/workspaces/ws_platform/permission-sets/${set.id}/members`,
      {
        method: 'POST',
        body: JSON.stringify({ userId: 'member' }),
      },
    )
    expect(assigned.status).toBe(200)
    expect((await call(member, '/workspaces/ws_platform/custom-objects')).status).toBe(200)
    const billing = await call(owner, '/workspaces/ws_platform/permission-sets', {
      method: 'POST',
      body: JSON.stringify({ name: 'Billing', permissions: ['billing.manage'] }),
    })
    expect(billing.status).toBe(400)
  })

  it('keeps permission sets owner-written so an admin cannot grant itself owner-only rights', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_platform'), 'owner')
    await store.addMembership({
      workspaceId: 'ws_platform',
      userId: 'admin',
      role: 'admin',
      status: 'active',
    })
    const admin = appFor(store, 'admin')
    const created = await call(admin, '/workspaces/ws_platform/permission-sets', {
      method: 'POST',
      body: JSON.stringify({ name: 'Me', permissions: ['platform.sso.manage'] }),
    })
    expect(created.status).toBe(403)
    expect(await created.json()).toMatchObject({
      error: { fields: { requiredPermission: 'access.manage' } },
    })
  })

  it('rejects a dataset join, an unconfirmed bot send, and a pasted SAML blob', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_platform'), 'owner')
    const owner = appFor(store, 'owner')
    const joined = await call(owner, '/workspaces/ws_platform/datasets', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Joined',
        kind: 'metrics',
        keys: ['leads'],
        join: { kind: 'custom_object' },
      }),
    })
    expect(joined.status).toBe(400)

    const saved = await call(owner, '/workspaces/ws_platform/datasets', {
      method: 'POST',
      body: JSON.stringify({ name: 'Leads', kind: 'metrics', keys: ['leads'] }),
    })
    expect(saved.status).toBe(201)
    const dataset = (await saved.json()) as { id: string }
    const rows = await call(owner, `/workspaces/ws_platform/datasets/${dataset.id}/rows`)
    const body = (await rows.json()) as {
      joined: boolean
      rows: Array<{ key: string; value: number | null }>
    }
    expect(body.joined).toBe(false)
    const leads = body.rows.find((row) => row.key === 'leads')
    expect(leads?.value === null || typeof leads?.value === 'number').toBe(true)

    const bot = await call(owner, '/workspaces/ws_platform/automations', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Follow up',
        steps: [
          { kind: 'message', text: 'Hello' },
          { kind: 'wait', seconds: 5 },
        ],
      }),
    })
    const botId = ((await bot.json()) as { id: string }).id
    const preview = await call(owner, `/workspaces/ws_platform/automations/${botId}/preview`, {
      method: 'POST',
      body: '{}',
    })
    expect(preview.status).toBe(200)
    expect(((await preview.json()) as { writes: boolean }).writes).toBe(false)
    const silent = await call(owner, `/workspaces/ws_platform/automations/${botId}/execute`, {
      method: 'POST',
      body: JSON.stringify({ confirm: false }),
    })
    expect(silent.status).toBe(409)
    const repo = await store.forWorkspace('ws_platform')
    expect(await repo.listAutomationOutbox(botId)).toEqual([])
    const auditBefore = await repo.listAudit()
    const confirmed = await call(owner, `/workspaces/ws_platform/automations/${botId}/execute`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    })
    expect(confirmed.status).toBe(409)
    expect((await confirmed.json()).error.code).toBe('BOT_RUNTIME_UNAVAILABLE')
    expect(await repo.listAutomationOutbox(botId)).toEqual([])
    expect(await repo.listAudit()).toEqual(auditBefore)

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const configured = await call(owner, '/workspaces/ws_platform/sso', {
      method: 'PUT',
      body: JSON.stringify({ issuer: 'https://idp.example', audience: 'aera', publicKeyPem: pem }),
    })
    expect(configured.status).toBe(200)
    expect(((await configured.json()) as { completed: boolean }).completed).toBe(false)
    const xml = await call(owner, '/workspaces/ws_platform/sso/assertions', {
      method: 'POST',
      body: JSON.stringify({ compact: '<saml:Assertion>ok</saml:Assertion>' }),
    })
    expect(xml.status).toBe(400)
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'https://idp.example',
        aud: 'aera',
        sub: 'owner@example.com',
        jti: 'assert-1',
        exp: Math.floor(Date.parse(NOW) / 1000) + 600,
      }),
    ).toString('base64url')
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString(
      'base64url',
    )
    const accepted = await call(owner, '/workspaces/ws_platform/sso/assertions', {
      method: 'POST',
      body: JSON.stringify({ compact: `${header}.${payload}.${signature}` }),
    })
    expect(accepted.status).toBe(201)
    const assertionId = ((await accepted.json()) as { id: string }).id
    const status = await call(owner, '/workspaces/ws_platform/sso')
    expect(((await status.json()) as { completed: boolean }).completed).toBe(false)
    const completed = await call(owner, '/workspaces/ws_platform/sso/complete', {
      method: 'POST',
      body: JSON.stringify({ assertionId }),
    })
    expect(completed.status).toBe(200)
    expect(((await completed.json()) as { completed: boolean }).completed).toBe(true)
    const after = await call(owner, '/workspaces/ws_platform/sso')
    expect(((await after.json()) as { completed: boolean }).completed).toBe(true)
  })

  it('does not mint an SSO session for suspended or deleted workspaces', async () => {
    for (const status of ['suspended', 'deleted'] as const) {
      const store = new MemoryTenantStore()
      await store.createOwnedWorkspace({ ...workspace('ws_sso_' + status), status }, 'owner')
      const owner = appFor(store, 'owner')
      const response = await call(owner, '/workspaces/ws_sso_' + status + '/sso/complete', {
        method: 'POST',
        body: JSON.stringify({ assertionId: 'a_fake_assertion' }),
      })
      expect(response.status).toBe(404)
      const payload = (await response.json()) as { error: { code: string } }
      expect(payload.error.code).toBe('WORKSPACE_NOT_FOUND')
    }
  })

  it('does not publish a draft page', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_platform'), 'owner')
    const owner = appFor(store, 'owner')
    const created = await call(owner, '/workspaces/ws_platform/content', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'page',
        slug: 'draft-note',
        title: 'Draft',
        body: 'Secret',
        seoTitle: 'Draft',
      }),
    })
    expect(created.status).toBe(201)
    const hidden = await owner.request('http://aera.test/v1/public/content/draft-note')
    expect(hidden.status).toBe(404)
    const id = ((await created.json()) as { id: string }).id
    expect(
      (
        await call(owner, `/workspaces/ws_platform/content/${id}/publish`, {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).toBe(200)
    const visible = await owner.request('http://aera.test/v1/public/content/draft-note')
    expect(visible.status).toBe(200)
    expect(((await visible.json()) as { body: string }).body).toBe('Secret')
  })
})
