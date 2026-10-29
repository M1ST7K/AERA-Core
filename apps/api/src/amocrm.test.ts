import { FakeAmo, jwt } from '@aera/connector-amocrm/testing'
import type { AmoTestResultDto, AuthSessionDto, WorkspaceSummaryDto } from '@aera/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const START = 1_790_000_000
const now = () => new Date(START * 1000)
const TOKEN = jwt({ exp: START + 86_400 })
const amo = new FakeAmo(START)
amo.accepted.add(TOKEN)

let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string
let workspaceId: string

async function call<T>(method: string, path: string, body?: unknown) {
  const res = await api.app.request(`/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T, text }
}

beforeAll(async () => {
  amo.users.push({ id: 501, name: 'Иванова' })
  for (let i = 0; i < 3; i += 1) amo.addLead({ price: 10_000 * (i + 1) })
  amo.updateLead(amo.leads[0]!.id, { status_id: 142 })
  const verification = new Map<string, string>()
  api = await bootstrapDemoApi({
    now,
    amoTransport: amo.transport,
    verificationMailer: {
      sendVerification: async (input) => {
        verification.set(input.email, input.token)
      },
    },
  })
  const reg = await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'owner@amo.example',
      password: 'long enough password',
      displayName: 'Owner',
    }),
  })
  token = ((await reg.json()) as AuthSessionDto).accessToken
  // Workspaces are created only after the email is verified.
  await api.app.request('/v1/auth/email-verification/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: verification.get('owner@amo.example') }),
  })
  const ws = await call<WorkspaceSummaryDto>('POST', '/workspaces', {
    name: 'Amo Co',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 1,
  })
  workspaceId = ws.body.id
})

describe('api: amoCRM onboarding', () => {
  it('probes the account and suggests the meaning of every pipeline stage', async () => {
    const res = await call<AmoTestResultDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/amocrm/test`,
      {
        address: 'https://demo.amocrm.ru/leads',
        accessToken: TOKEN,
      },
    )
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      account: { descriptor: 'demo.amocrm.ru', name: 'Демо-аккаунт', currency: 'RUB' },
    })
    const statuses = res.body.ok ? res.body.pipelines[0]!.statuses : []
    expect(statuses.find((s) => s.key === '1:142')?.state).toBe('completed')
    expect(res.text).not.toContain(TOKEN)
  })

  it('reports a rejected token as a result, not as a server error', async () => {
    const res = await call<AmoTestResultDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/amocrm/test`,
      {
        address: 'demo',
        accessToken: 'wrong',
      },
    )
    expect(res.body).toEqual({ ok: false, code: 'AUTH_INVALID' })
  })

  it('rejects addresses outside amoCRM', async () => {
    const res = await call('POST', `/workspaces/${workspaceId}/sources/amocrm/test`, {
      address: 'https://internal.example.com',
      accessToken: TOKEN,
    })
    expect(res.status).toBe(422)
  })

  it('activates the connection and syncs deals into canonical records', async () => {
    const res = await call<{ connection: { id: string; displayName: string } }>(
      'POST',
      `/workspaces/${workspaceId}/sources/amocrm`,
      { address: 'demo.amocrm.ru', accessToken: TOKEN, statusMap: { '1:12': 'committed' } },
    )
    expect(res.status).toBe(201)
    expect(res.text).not.toContain(TOKEN)
    expect(res.body.connection.displayName).toBe('Демо-аккаунт')
    await api.syncIdle()
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const records = await repo.listRecords()
    const deals = records.filter((r) => r.canonicalType === 'opportunity')
    expect(deals).toHaveLength(3)
    expect(deals.filter((d) => d.state === 'completed')).toHaveLength(1)
    expect(records.filter((r) => r.canonicalType === 'staff_member')).toHaveLength(1)
    const [connection] = await repo.listConnections()
    // The connection also keeps the account's pipeline catalog for funnel analytics.
    expect(connection?.config).toMatchObject({
      subdomain: 'demo',
      zone: 'amocrm.ru',
      currency: 'RUB',
    })
    expect(connection?.config?.['pipelineCatalog']).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: '1', name: 'Продажи' })]),
    )
  })

  it('refuses status overrides for stages the account does not have', async () => {
    const res = await call('POST', `/workspaces/${workspaceId}/sources/amocrm`, {
      address: 'demo',
      accessToken: TOKEN,
      statusMap: { '9:9': 'completed' },
    })
    expect(res.status).toBe(422)
  })
})
