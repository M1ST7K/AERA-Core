import { FakeAmo, jwt } from '@aera/connector-amocrm/testing'
import { buildGenericEvent, presetById, type IntegratorPreset } from '@aera/connector-presets'
import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type {
  ActivatedPresetSourceDto,
  ApiErrorDto,
  AuthSessionDto,
  ConnectorPresetsDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const START = 1_790_000_000
const now = () => new Date(START * 1000)
const AMO_TOKEN = jwt({ exp: START + 86_400 })
const HUBSPOT_TOKEN = 'pat-na1-secret-value'
const DIRECT_TOKEN = 'y0_direct-secret'
const INTERCOM_TOKEN = 'intercom-test-only'
const SQNS_TOKEN = 'sqns-manual-token-fixture'
const SECOND_HUBSPOT_TOKEN = 'pat-na1-same-portal'
const PLANFIX_TOKEN = 'planfix-secret-value'
const ROTATED_PLANFIX_TOKEN = 'planfix-rotated-value'
const hubspotTokens = new Set([HUBSPOT_TOKEN])
const planfixTokens = new Set([PLANFIX_TOKEN])
const amo = new FakeAmo(START)
amo.accepted.add(AMO_TOKEN)

/** HubSpot CRM v3 list responses (docs shape); no network. */
const requests: SafeRequest[] = []
async function hubspot(request: SafeRequest): Promise<JsonResponse> {
  requests.push(request)
  const ok = (body: unknown): JsonResponse => ({
    status: 200,
    headers: {},
    body,
    bytes: 0,
    durationMs: 1,
  })
  // Yandex Direct Reports service: a TSV report with the column header row only.
  if (request.url.host === 'api.direct.yandex.com') {
    if (request.headers['authorization'] !== `Bearer ${DIRECT_TOKEN}`)
      return { status: 401, headers: {}, body: null, bytes: 0, durationMs: 1 }
    const day = new Date((START - 86_400) * 1000).toISOString().slice(0, 10)
    if (request.url.pathname === '/json/v501/clients')
      return ok({ result: { Clients: [{ ClientId: 123456789 }] } })
    return ok(
      `Date\tCampaignId\tCampaignName\tImpressions\tClicks\tCost\n${day}\t42\tПоиск\t100\t5\t1500.00\n`,
    )
  }
  if (request.url.host === 'api.intercom.io') {
    if (request.headers['authorization'] !== `Bearer ${INTERCOM_TOKEN}`)
      return { status: 401, headers: {}, body: null, bytes: 0, durationMs: 1 }
    return ok({ data: [], pages: { next: null } })
  }
  // The SQNS fixture models provider authorization and the list endpoints without
  // returning any patient PII to AERA's stored canonical records.
  if (request.url.host === 'app3.sqns.ru') {
    if (request.headers['authorization'] !== `Bearer ${SQNS_TOKEN}`)
      return { status: 401, headers: {}, body: null, bytes: 0, durationMs: 1 }
    const meta = { page: 1, lastPage: 1, maxPerPage: 100, total: 1 }
    if (request.url.pathname === '/api/v2/client')
      return ok({
        data: [{ id: 55, name: 'Fixture Sensitive Patient', phone: '+79990000000' }],
        meta,
      })
    if (request.url.pathname === '/api/v2/visit')
      return ok({
        data: [{
          id: 123,
          clientId: 55,
          totalCost: '3500',
          attendance: 1,
          deleted: false,
          create_date: '2026-09-01 10:00:00',
          update_date: '2026-09-02 12:00:00',
          clinicalNote: 'Fixture clinical secret',
        }],
        meta,
      })
    return { status: 404, headers: {}, body: null, bytes: 0, durationMs: 1 }
  }
  // Planfix REST lists for one account; the account's address is in the URL.
  if (request.url.host === 'acme.planfix.ru') {
    if (![...planfixTokens].some((t) => request.headers['authorization'] === `Bearer ${t}`))
      return { status: 401, headers: {}, body: null, bytes: 0, durationMs: 1 }
    return ok(request.url.pathname.endsWith('/task/list') ? { tasks: [] } : { contacts: [] })
  }
  if (![...hubspotTokens].some((t) => request.headers['authorization'] === `Bearer ${t}`))
    return { status: 401, headers: {}, body: null, bytes: 0, durationMs: 1 }
  const at = new Date((START - 3_600) * 1000).toISOString()
  if (request.url.pathname === '/integrations/v1/me') return ok({ portalId: 123456789 })
  if (request.url.pathname === '/crm/v3/objects/deals')
    return ok({
      results: [
        {
          id: '1',
          properties: { amount: '1200.50', dealstage: 'closedwon' },
          createdAt: at,
          updatedAt: at,
        },
        {
          id: '2',
          properties: { amount: null, dealstage: 'appointmentscheduled' },
          createdAt: at,
          updatedAt: at,
        },
      ],
    })
  if (request.url.pathname === '/crm/v3/objects/contacts')
    return ok({
      results: [{ id: '9', properties: { firstname: 'Ann' }, createdAt: at, updatedAt: at }],
    })
  return { status: 404, headers: {}, body: null, bytes: 0, durationMs: 1 }
}

let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string
let workspaceId: string

async function call<T>(method: string, path: string, body?: unknown, auth = true) {
  const res = await api.app.request(`/v1${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T, text }
}

beforeAll(async () => {
  for (let i = 0; i < 2; i += 1) amo.addLead({ price: 10_000 * (i + 1) })
  const verification = new Map<string, string>()
  api = await bootstrapDemoApi({
    now,
    amoTransport: amo.transport,
    restTransport: hubspot,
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
      email: 'owner@presets.example',
      password: 'long enough password',
      displayName: 'Owner',
    }),
  })
  expect(reg.status).toBe(201)
  const verified = await api.app.request('/v1/auth/email-verification/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: verification.get('owner@presets.example') }),
  })
  expect(verified.status).toBe(200)
  // Registration tokens are intentionally revoked on email verification.
  // Sign in again; never weaken session revocation to make this fixture pass.
  const login = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@presets.example', password: 'long enough password' }),
  })
  expect(login.status).toBe(200)
  token = ((await login.json()) as AuthSessionDto).accessToken
  const ws = await call<WorkspaceSummaryDto>('POST', '/workspaces', {
    name: 'Preset Co',
    baseCurrency: 'USD',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 3,
  })
  workspaceId = ws.body.id
}, 30_000)

describe('api: connector presets', () => {
  it('lists the localized catalog to signed-in users only, without internals', async () => {
    expect((await call('GET', '/connector-presets', undefined, false)).status).toBe(401)
    const ru = await call<ConnectorPresetsDto>('GET', '/connector-presets')
    expect(ru.status).toBe(200)
    expect(ru.body.presets).toHaveLength(79)
    expect(ru.body.presets.find((p) => p.id === 'vk-ads')).toMatchObject({
      category: 'advertising',
      oauth: true,
      oauthOnly: true,
      fields: [
        expect.objectContaining({ key: 'currency' }),
        expect.objectContaining({ key: 'utmCampaign' }),
        expect.objectContaining({ key: 'utmSource', optional: true }),
        expect.objectContaining({ key: 'utmMedium', optional: true }),
      ],
    })
    expect(ru.body.presets.find((p) => p.id === 'yandex-direct')).toMatchObject({ oauth: true })
    expect(ru.body.presets.find((p) => p.id === 'yandex-direct')).not.toHaveProperty('oauthOnly')
    const bitrix = ru.body.presets.find((p) => p.id === 'bitrix24')!
    expect(bitrix).toMatchObject({ method: 'api', category: 'crm', region: 'ru' })
    expect(bitrix.fields.find((f) => f.key === 'webhook')).toMatchObject({
      secret: true,
      label: 'Код входящего вебхука',
    })
    expect(ru.body.presets.find((p) => p.id === 'generic_webhook')?.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'entityTypes', secret: false })]),
    )
    expect(ru.text).not.toMatch(/"(resources|fieldMaps|statusMaps|baseUrl)":/)
    const en = await call<ConnectorPresetsDto>('GET', '/connector-presets?locale=en')
    expect(en.body.presets.find((p) => p.id === 'tilda')!.instructions!.steps[0]).toMatch(/^Create/)
    expect(en.body.presets.find((p) => p.id === 'tilda')!.instructions!.steps[1]).toContain('X-AERA-Token')
  })

  it('validates required values and never echoes secrets', async () => {
    const res = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/hubspot`,
      {
        values: { currency: 'usd' },
      },
    )
    expect(res.status).toBe(422)
    expect(res.body.error.fields).toEqual({ token: 'REQUIRED', currency: 'INVALID_FORMAT' })
    const unknown = await call('POST', `/workspaces/${workspaceId}/sources/presets/nope`, {
      values: {},
    })
    expect(unknown.status).toBe(404)
    const rejected = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/hubspot`,
      {
        values: { token: 'wrong-token' },
      },
    )
    // A refused key is a source error naming the resource, never a form-field error that the
    // cabinet cannot attach to any field.
    expect(rejected.status).toBe(502)
    expect(rejected.body.error.code).toBe('SOURCE_AUTH_INVALID')
    expect(rejected.body.error.fields).toEqual({ resource: 'deals' })
    expect(rejected.text).not.toContain('wrong-token')
  })

  it('rejects legacy Bitrix webhooks and MoySklad pasted tokens for new sources', async () => {
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const before = (await repo.listConnections()).length
    const requestCount = requests.length
    const fixtures = [
      {
        id: 'bitrix24',
        code: 'OAUTH_REQUIRED',
        values: {
          portal: 'owner.bitrix24.ru',
          webhook: '1/example-secret-not-real',
        },
      },
      {
        id: 'moysklad',
        code: 'ACCOUNT_LOGIN_REQUIRED',
        values: {
          token: 'example-customer-token-not-real',
          currency: 'RUB',
        },
      },
    ]
    for (const { id, code, values } of fixtures) {
      const res = await call<ApiErrorDto>(
        'POST',
        `/workspaces/${workspaceId}/sources/presets/${id}`,
        { values },
      )
      expect(res.status, id).toBe(409)
      expect(res.body.error.code).toBe(code)
      for (const secret of Object.values(values)) expect(res.text).not.toContain(secret)
    }
    expect(requests.length).toBe(requestCount)
    expect((await repo.listConnections()).length).toBe(before)
  })

  it('still routes MoySklad account login through an authenticated provider read', async () => {
    const secret = 'test-only-moysklad-password'
    const res = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/moysklad/login`,
      { values: { login: 'owner@example.invalid', password: secret, currency: 'RUB' } },
    )
    // Our fake transport has no MoySklad account. The provider rejects this
    // credential; critically the endpoint did not fall back to token activation.
    expect(res.status).toBe(502)
    expect(res.body.error.code).toMatch(/^SOURCE_/)
    expect(res.text).not.toContain(secret)
  })

  it('requires an SQNS Auth token and rejects invalid credentials without persisting a source', async () => {
    const listed = await call<ConnectorPresetsDto>('GET', '/connector-presets')
    const fields = listed.body.presets.find((p) => p.id === 'sqns')!.fields
    expect(fields.map((field) => field.key)).toEqual(['server', 'accessToken', 'currency'])
    expect(fields.find((field) => field.key === 'accessToken')).toMatchObject({ secret: true })

    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const savedBefore = (await repo.listConnections()).length
    const before = requests.length
    const secret = 'sqns-invalid-fixture'
    const response = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/sqns`,
      { values: { server: 'app3.sqns.ru', accessToken: secret, currency: 'RUB' } },
    )
    expect(response.status).toBe(502)
    expect(response.body.error.code).toBe('SOURCE_AUTH_INVALID')
    expect(response.text).not.toContain(secret)
    expect((await repo.listConnections()).length).toBe(savedBefore)
    expect(requests.length).toBeGreaterThan(before)
    expect(requests.at(-1)?.url.origin).toBe('https://app3.sqns.ru')
    expect(requests.at(-1)?.url.pathname).toBe('/api/v2/client')
    expect(requests.at(-1)?.headers['authorization']).toBe(`Bearer ${secret}`)
    expect(requests.at(-1)?.url.toString()).not.toContain(secret)
  })

  it('activates SQNS with a manual Auth token, stores no patient PII and blocks a duplicate', async () => {
    const values = { server: 'app3.sqns.ru', accessToken: SQNS_TOKEN, currency: 'RUB' }
    const response = await call<ActivatedPresetSourceDto>(
      'POST', `/workspaces/${workspaceId}/sources/presets/sqns`, { values },
    )
    expect(response.status).toBe(201)
    expect(response.text).not.toContain(SQNS_TOKEN)
    expect(response.body.connection.displayName).toBe('SQNS')
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    try {
        const connection = (await repo.listConnections()).find(
        (item) => item.id === response.body.connection.id,
      )!
      // A single-source reservation is scoped by the workspace, NOT an attested clinic ID.
      expect(connection.sourceIdentity).toBe('rest-api:singleton:sqns')
      expect(connection.config).toMatchObject({
        template: 'sqns',
        baseUrl: 'https://app3.sqns.ru/api/v2',
        auth: { kind: 'bearer' },
      })
      expect(JSON.stringify(connection.config)).not.toContain(SQNS_TOKEN)
      expect(await api.runtime.vault.get(repo, {
        workspaceId, connectionId: connection.id,
      })).toEqual({ token: SQNS_TOKEN })

      await api.syncIdle()
      const records = (await repo.listRecords()).filter((record) => record.connectionId === connection.id)
      expect(records.some((record) => record.canonicalType === 'customer')).toBe(true)
      expect(records.some((record) => record.canonicalType === 'booking')).toBe(true)
      const stored = JSON.stringify(records)
      expect(stored).not.toMatch(/Fixture Sensitive Patient|79990000000|Fixture clinical secret/)
      expect(records.some((record) => record.canonicalType === 'payment')).toBe(false)

      // A different token might represent a different clinic on the same shared API host.
      // The singleton is NOT proof of upstream identity; rotation cannot mix clinic histories.
      const requestCount = requests.length
      const rotation = await call<ApiErrorDto>(
        'PUT', `/workspaces/${workspaceId}/connections/${connection.id}/credentials`,
        { values },
      )
      expect(rotation.status).toBe(409)
      expect(rotation.body.error.code).toBe('SOURCE_IDENTITY_UNVERIFIED')
      expect(rotation.text).not.toContain(SQNS_TOKEN)
      expect(requests.length).toBe(requestCount)
      expect(await api.runtime.vault.get(repo, {
        workspaceId, connectionId: connection.id,
      })).toEqual({ token: SQNS_TOKEN })

      // No provider-attested clinic identity: the configured API resource map is immutable.
      const mappingChange = await call<ApiErrorDto>(
        'PUT', `/workspaces/${workspaceId}/connections/${connection.id}/config`, {},
      )
      expect(mappingChange.status).toBe(409)
      expect(mappingChange.body.error.code).toBe('SOURCE_IDENTITY_UNVERIFIED')
      expect(requests.length).toBe(requestCount)

      const before = (await repo.listConnections()).length
      const duplicate = await call<ApiErrorDto>(
        'POST', `/workspaces/${workspaceId}/sources/presets/sqns`,
        { values, displayName: 'Same SQNS Again' },
      )
      expect(duplicate.status).toBe(409)
      expect(duplicate.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')
      expect(duplicate.text).not.toContain(SQNS_TOKEN)
      expect((await repo.listConnections()).length).toBe(before)
    } finally {
      // The fixture shares one workspace and its business-source entitlement.
      await repo.removeConnection(response.body.connection.id)
    }
  })

  it('creates a REST connection from an api preset, probes it and syncs canonical records', async () => {
    const res = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/hubspot`,
      { values: { token: HUBSPOT_TOKEN } },
    )
    expect(res.status).toBe(201)
    expect(res.text).not.toContain(HUBSPOT_TOKEN)
    expect(res.body.webhook).toBeNull()
    expect(res.body.connection.displayName).toBe('HubSpot')
    await api.syncIdle()
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = (await repo.listConnections()).find((c) => c.id === res.body.connection.id)!
    expect(connection.providerKey).toBe('rest-api')
    expect(connection.category).toBe('crm')
    expect(connection.config).toMatchObject({
      baseUrl: 'https://api.hubapi.com',
      template: 'hubspot',
    })
    expect(JSON.stringify(connection.config)).not.toContain(HUBSPOT_TOKEN)
    const vault = await api.runtime.vault.get(repo, { workspaceId, connectionId: connection.id })
    expect(vault).toEqual({ token: HUBSPOT_TOKEN })
    const deals = (await repo.listRecords()).filter(
      (r) => r.connectionId === connection.id && r.canonicalType === 'opportunity',
    )
    expect(deals).toHaveLength(2)
    const won = deals.find((d) => d.source.providerEntityId === '1')!
    expect(won.state).toBe('completed')
    expect(won.attributes.expectedValue).toEqual({ amountMinor: 120_050, currency: 'USD' })
    expect(
      deals.find((d) => d.source.providerEntityId === '2')!.attributes.expectedValue ?? null,
    ).toBeNull()
  })

  it('rejects Intercom manual tokens now that official OAuth is mandatory', async () => {
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const before = (await repo.listConnections()).length
    const rejected = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/intercom`,
      { values: { token: INTERCOM_TOKEN } },
    )
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.code).toBe('OAUTH_REQUIRED')
    expect(rejected.text).not.toContain(INTERCOM_TOKEN)
    expect((await repo.listConnections()).length).toBe(before)
  })

  it('rejects another HubSpot grant for the same verified portal, even with a new token', async () => {
    hubspotTokens.add(SECOND_HUBSPOT_TOKEN)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const before = (await repo.listConnections()).length
    const duplicate = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/hubspot`,
      { values: { token: SECOND_HUBSPOT_TOKEN }, displayName: 'Another HubSpot' },
    )
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')
    expect((await repo.listConnections()).length).toBe(before)
    hubspotTokens.delete(SECOND_HUBSPOT_TOKEN)
  })

  it('creates a token-verified webhook source for an integrator preset', async () => {
    const res = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/salesforce`,
      { displayName: 'Salesforce EU' },
    )
    expect(res.status).toBe(201)
    expect(res.body.jobId).toBeNull()
    const webhook = res.body.webhook!
    expect(webhook.path).toBe(`/v1/webhooks/${workspaceId}/${res.body.connection.id}`)
    expect(webhook.secret.length).toBeGreaterThanOrEqual(43)
    const preset = presetById('salesforce') as IntegratorPreset
    const body = JSON.stringify(
      buildGenericEvent(preset.events[0]!, {
        Id: '006A',
        Amount: 5000,
        CurrencyIsoCode: 'EUR',
        StageName: 'Closed Won',
        LastModifiedDate: new Date((START - 60) * 1000).toISOString(),
      }),
    )
    const post = (headers: Record<string, string>) =>
      api.app.request(webhook.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      })
    expect((await post({ 'x-aera-token': 'guess' })).status).toBe(401)
    const accepted = await post({ [webhook.header]: webhook.secret })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ accepted: 1, duplicates: 0 })
    expect(await (await post({ [webhook.header]: webhook.secret })).json()).toEqual({
      accepted: 0,
      duplicates: 1,
    })
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const record = (await repo.listRecords()).find(
      (r) => r.connectionId === res.body.connection.id,
    )!
    expect(record).toMatchObject({
      canonicalType: 'opportunity',
      state: 'completed',
      attributes: { expectedValue: { amountMinor: 500_000, currency: 'EUR' } },
    })
    const connection = (await repo.listConnections()).find((c) => c.id === res.body.connection.id)!
    expect(connection.kind).toBe('auxiliary')
    expect(connection.config).toEqual({
      verification: 'token',
      template: 'salesforce',
      entityTypes: ['opportunity'],
    })
    expect(connection.sourceIdentity).toBe('generic-webhook:webhook-preset:salesforce')

    const before = (await repo.listConnections()).length
    const duplicate = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/salesforce`,
      { displayName: 'Same Salesforce, new secret' },
    )
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')
    expect((await repo.listConnections()).length).toBe(before)
    // A different provider preset is not blocked by the Salesforce reservation.
    const another = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/zoho_crm`,
      { displayName: 'Zoho' },
    )
    expect(another.status).toBe(201)
  })

  it('does not treat provisioning a Tilda webhook as a verified website connection', async () => {
    const attempt = await call<{
      attempt: { id: string; method: string; state: string }
    }>('POST', `/workspaces/${workspaceId}/smart-connect/attempts`, {
      providerId: 'tilda',
      idempotencyKey: 'tilda-unverified-setup-regression',
    })
    expect(attempt.status).toBe(201)
    expect(attempt.body.attempt.method).toBe('integrator')
    expect(attempt.body.attempt.state).toBe('WAITING_INTEGRATOR')

    const provisioned = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/tilda`,
      { displayName: 'Tilda' },
    )
    expect(provisioned.status).toBe(201)
    expect(provisioned.body.webhook?.path).toContain('/v1/webhooks/')
    const linked = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/smart-connect/attempts/${attempt.body.attempt.id}/link`,
      { connectionId: provisioned.body.connection.id },
    )
    expect(linked.status).toBe(409)
    expect(linked.body.error.code).toBe('CONNECT_ATTEMPT_UNVERIFIED')
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    expect((await repo.getConnectAttempt(attempt.body.attempt.id))?.state).toBe('WAITING_INTEGRATOR')
    const source = await repo.getConnection(provisioned.body.connection.id)
    expect(source?.providerKey).toBe('generic-webhook')
    expect(source?.config?.['template']).toBe('tilda')
    expect(await repo.getCredential(provisioned.body.connection.id)).toBeDefined()
    const removed = await call('DELETE',
      `/workspaces/${workspaceId}/connections/${provisioned.body.connection.id}`)
    expect(removed.status).toBe(204)
    expect((await repo.getConnection(provisioned.body.connection.id))?.health.status).toBe('disconnected')
    expect(await repo.getCredential(provisioned.body.connection.id)).toBeUndefined()
    // The user can safely create another Tilda endpoint after removing the first.
    const retry = await call<ActivatedPresetSourceDto>(
      'POST', `/workspaces/${workspaceId}/sources/presets/tilda`,
      { displayName: 'Tilda replacement' },
    )
    expect(retry.status).toBe(201)
    const url = retry.body.webhook!.path
    const key = retry.body.webhook!.secret
    const post = async (payload: string, suppliedKey = key) =>
      api.app.request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-aera-token': suppliedKey,
        },
        body: payload,
      })
    expect((await post('test=test')).status).toBe(200)
    expect((await repo.getConnection(retry.body.connection.id))?.health.status).toBe('action_required')
    expect((await repo.getConnection(retry.body.connection.id))?.health.lastWebhookAt ?? null).toBeNull()
    expect((await post('tranid=1111%3A2222', 'invalid-secret')).status).toBe(401)
    const accepted = await post('tranid=1111%3A2222&Email=private%40mail.com&Name=Private')
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toMatchObject({ accepted: 1, duplicates: 0 })
    expect((await repo.getConnection(retry.body.connection.id))?.health.status).toBe('healthy')
    expect(Date.parse((await repo.getConnection(retry.body.connection.id))?.health.lastWebhookAt ?? '')).not.toBeNaN()
    const repeated = await post('tranid=1111%3A2222&Email=private%40mail.com')
    expect(repeated.status).toBe(200)
    expect(await repeated.json()).toMatchObject({ duplicates: 1 })
  })

  it('serializes simultaneous integrator preset activation to one live source', async () => {
    const path = `/workspaces/${workspaceId}/sources/presets/xero`
    const replies = await Promise.all([
      call<ActivatedPresetSourceDto | ApiErrorDto>('POST', path, { displayName: 'Xero A' }),
      call<ActivatedPresetSourceDto | ApiErrorDto>('POST', path, { displayName: 'Xero B' }),
    ])
    expect(replies.map((response) => response.status).sort()).toEqual([201, 409])
    const blocked = replies.find((response) => response.status === 409)!
    expect((blocked.body as ApiErrorDto).error.code).toBe('SOURCE_ALREADY_CONNECTED')
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    expect(
      (await repo.listConnections()).filter((row) => row.config?.['template'] === 'xero'),
    ).toHaveLength(1)
  })

  it('allows explicit independent webhook streams but rejects reuse of the same stream code', async () => {
    const path = `/workspaces/${workspaceId}/sources/presets/generic_webhook`
    const create = (flowKey: string) =>
      call<ActivatedPresetSourceDto | ApiErrorDto>('POST', path, {
        values: { entityTypes: 'lead', flowKey },
      })
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const createdIds: string[] = []
    try {
      const first = await create('branch_north')
      const second = await create('branch_south')
      if (first.status === 201)
        createdIds.push((first.body as ActivatedPresetSourceDto).connection.id)
      if (second.status === 201)
        createdIds.push((second.body as ActivatedPresetSourceDto).connection.id)
      expect(first.status).toBe(201)
      expect(second.status).toBe(201)
      const duplicate = await create('branch_north')
      expect(duplicate.status).toBe(409)
      expect((duplicate.body as ApiErrorDto).error.code).toBe('SOURCE_ALREADY_CONNECTED')
      const rows = await repo.listConnections()
      expect(rows.find((v) => v.config?.['flowKey'] === 'branch_north')?.sourceIdentity).toBe(
        'generic-webhook:webhook-preset:generic_webhook:branch_north',
      )
    } finally {
      // This suite shares a workspace fixture: clean up only the streams created by
      // this regression, or the later default-webhook scenario sees extra sources.
      for (const id of createdIds) await repo.removeConnection(id)
    }
  })

  it('declares only selected capabilities for the native generic webhook', async () => {
    const res = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/generic_webhook`,
      { values: { entityTypes: 'marketing_performance' } },
    )
    expect(res.status).toBe(201)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = (await repo.listConnections()).find((c) => c.id === res.body.connection.id)!
    expect(connection.kind).toBe('auxiliary')
    expect(connection.capabilities.marketingPerformance).toBe(true)
    expect(connection.capabilities.leads).toBe(false)
    expect(connection.capabilities.payments).toBe(false)
    expect(connection.config).toMatchObject({ entityTypes: ['marketing_performance'] })

    const duplicate = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/generic_webhook`,
      { values: { entityTypes: 'lead' }, displayName: 'Second webhook' },
    )
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')
    expect(
      (await repo.listConnections()).filter(
        (row) => row.config?.['template'] === 'generic_webhook',
      ),
    ).toHaveLength(1)
  })

  it('creates the native amoCRM connection through its own onboarding path', async () => {
    const res = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/amocrm`,
      { values: { address: 'demo.amocrm.ru', accessToken: AMO_TOKEN } },
    )
    expect(res.status).toBe(201)
    expect(res.text).not.toContain(AMO_TOKEN)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = (await repo.listConnections()).find((c) => c.id === res.body.connection.id)!
    expect(connection.providerKey).toBe('amocrm')
  })

  it('rejects a repeat native amoCRM portal even when the active source predates source_identity', async () => {
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const prior = (await repo.listConnections()).find(
      (c) => c.providerKey === 'amocrm' && c.health.status !== 'disconnected',
    )
    expect(prior).toBeDefined()
    const duplicate = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/amocrm`,
      { values: { address: 'demo.amocrm.ru', accessToken: AMO_TOKEN } },
    )
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')
  })

  it('connects an ad cabinet as an auxiliary source even when all business slots are used', async () => {
    const res = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/yandex-direct`,
      { values: { token: DIRECT_TOKEN, currency: 'RUB' } },
    )
    expect(res.status).toBe(201)
    expect(res.text).not.toContain(DIRECT_TOKEN)
    await api.syncIdle()
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = (await repo.listConnections()).find((c) => c.id === res.body.connection.id)!
    expect(connection).toMatchObject({ kind: 'auxiliary', category: 'advertising' })
    expect(connection.capabilities.adSpend).toBe(true)
    const spend = (await repo.listRecords()).filter((r) => r.connectionId === connection.id)
    expect(spend).toHaveLength(1)
    expect(spend[0]).toMatchObject({
      canonicalType: 'marketing_performance',
      attributes: { spend: { amountMinor: 150_000, currency: 'RUB' }, campaignId: '42' },
    })
  })

  it('declares spend only for ad cabinets connected through an integration platform', async () => {
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const capabilitiesOf = async (presetId: string) => {
      const res = await call<ActivatedPresetSourceDto>(
        'POST',
        `/workspaces/${workspaceId}/sources/presets/${presetId}`,
        {},
      )
      expect(res.status, presetId).toBe(201)
      return (await repo.getConnection(res.body.connection.id))!
    }
    const ads = await capabilitiesOf('google_ads')
    expect(ads).toMatchObject({ kind: 'auxiliary', category: 'advertising' })
    expect(ads.capabilities.adSpend).toBe(true)
    expect((await capabilitiesOf('google_analytics_4')).capabilities.adSpend).toBe(false)
  })

  it('refuses a key for an OAuth-only system and points to the consent flow', async () => {
    const res = await call<ApiErrorDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/vk-ads`,
      { values: { currency: 'RUB' } },
    )
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OAUTH_REQUIRED')
  })

  it('reconnects a key source in place: same source, new key in the vault, old one refused', async () => {
    const created = await call<ActivatedPresetSourceDto>(
      'POST',
      `/workspaces/${workspaceId}/sources/presets/planfix`,
      { values: { account: 'acme.planfix.ru', token: PLANFIX_TOKEN }, displayName: 'Planfix' },
    )
    expect(created.status).toBe(201)
    expect(created.body.connection.reconnect).toEqual({ method: 'key', provider: 'planfix' })
    await api.syncIdle()
    const id = created.body.connection.id
    const path = `/workspaces/${workspaceId}/connections/${id}/credentials`
    const wrong = await call<ApiErrorDto>('PUT', path, {
      values: { account: 'acme.planfix.ru', token: 'planfix-wrong' },
    })
    expect(wrong.status).toBe(502)
    expect(wrong.text).not.toContain('planfix-wrong')
    // A key for another Planfix account is refused before it is tried.
    const other = await call<ApiErrorDto>('PUT', path, {
      values: { account: 'other.planfix.ru', token: PLANFIX_TOKEN },
    })
    expect(other.status).toBe(409)
    expect(other.body.error.code).toBe('SOURCE_ACCOUNT_MISMATCH')

    planfixTokens.add(ROTATED_PLANFIX_TOKEN)
    planfixTokens.delete(PLANFIX_TOKEN)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const before = (await repo.listConnections()).length
    const done = await call<{ connection: { id: string }; jobId: string }>('PUT', path, {
      values: { account: 'acme.planfix.ru', token: ROTATED_PLANFIX_TOKEN },
    })
    expect(done.status).toBe(200)
    expect(done.text).not.toContain(ROTATED_PLANFIX_TOKEN)
    expect(done.body.connection.id).toBe(id)
    expect((await repo.listConnections()).length).toBe(before)
    expect(await api.runtime.vault.get(repo, { workspaceId, connectionId: id })).toEqual({
      token: ROTATED_PLANFIX_TOKEN,
    })
    await api.syncIdle()
    expect((await repo.getConnection(id))?.health.status).toBe('healthy')

    // While a sync runs on the old key, the key is not swapped under it.
    const at = now().toISOString()
    await repo.insertSyncJobUnlessPending({
      id: 'running_planfix',
      workspaceId,
      connectionId: id,
      kind: 'incremental',
      state: 'running',
      cursor: null,
      recordsFetched: 0,
      recordsNormalized: 0,
      duplicates: 0,
      warnings: [],
      retryCount: 0,
      nextRetryAt: null,
      startedAt: at,
      finishedAt: null,
      durationMs: null,
      errorCode: null,
      leaseExpiresAt: null,
      leaseOwner: null,
    })
    const busy = await call<ApiErrorDto>('PUT', path, {
      values: { account: 'acme.planfix.ru', token: ROTATED_PLANFIX_TOKEN },
    })
    expect(busy.status).toBe(409)
    expect(busy.body.error.code).toBe('SYNC_IN_PROGRESS')
  })

  it('does not reconnect a system whose key does not name the account', async () => {
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const source = (await repo.listConnections()).find((c) => c.config?.['template'] === 'hubspot')!
    const list = await call<{ connections: Array<{ id: string; reconnect: unknown }> }>(
      'GET',
      `/workspaces/${workspaceId}/connections`,
    )
    expect(list.body.connections.find((c) => c.id === source.id)?.reconnect).toBeNull()
    const res = await call<ApiErrorDto>(
      'PUT',
      `/workspaces/${workspaceId}/connections/${source.id}/credentials`,
      { values: { token: HUBSPOT_TOKEN } },
    )
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('PRESET_RECONNECT_UNSUPPORTED')
  })

  it('requires the admin role', async () => {
    const res = await call('POST', `/workspaces/other-workspace/sources/presets/hubspot`, {
      values: {},
    })
    expect(res.status).toBe(404)
  })
})
