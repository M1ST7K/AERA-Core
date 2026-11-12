import type { AmoRequest, AmoResponse } from '@aera/connector-amocrm'
import {
  parseRestConfig,
  type EgressPolicy,
  type RestTransport,
  type SafeRequest,
} from '@aera/connector-rest'
import {
  connections,
  createPgliteDb,
  DrizzleExternalWriteApprovalStore,
  workspaces,
} from '@aera/db'
import {
  workspaceRoleHasPermission,
  type AuditEntry,
  type Connection,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { registerCrmActionRoutes, type CrmActionStore } from './crm-actions'
import { HttpError, type Env } from './http'

const AT = Date.parse('2026-11-06T12:00:00.000Z')
const WEBHOOK = '1/webhooksecret'

const bitrixConnection = (): Connection => {
  const parsed = parseRestConfig({
    baseUrl: 'https://acme.bitrix24.ru/rest',
    template: 'bitrix24',
    auth: { kind: 'path_secret' },
    resources: [
      {
        key: 'deals',
        entityType: 'opportunity',
        path: '/crm.deal.list.json',
        idPath: 'ID',
        responseRoot: 'result',
      },
    ],
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return {
    id: 'conn_b24',
    providerKey: 'rest-api',
    workspaceId: 'ws_a',
    config: {
      ...(parsed.value as unknown as Record<string, unknown>),
      pipelineCatalog: [
        {
          id: '1',
          name: 'Продажи',
          stages: [
            { id: 'PREPARATION', name: 'Подготовка', order: 20 },
            { id: 'NEW', name: 'Новая', order: 10 },
          ],
        },
        { id: 'default', name: 'Общая', stages: [{ id: 'NEW', name: 'Новая', order: 10 }] },
      ],
    },
    health: { status: 'healthy' },
  } as unknown as Connection
}
const amoConnection = (): Connection =>
  ({
    id: 'conn_amo',
    providerKey: 'amocrm',
    workspaceId: 'ws_a',
    config: {
      subdomain: 'acme',
      zone: 'amocrm.ru',
      currency: 'RUB',
      pipelineCatalog: [
        {
          id: '10',
          name: 'Воронка',
          order: 0,
          stages: [
            { id: '100', name: 'Первичный контакт', order: 0 },
            { id: '101', name: 'Переговоры', order: 1 },
          ],
        },
        { id: '11', name: 'Другая', order: 1, stages: [{ id: '110', name: 'Новая', order: 0 }] },
      ],
    },
    health: { status: 'healthy' },
  }) as unknown as Connection

type Bitrix = {
  deal: {
    ID: string
    ASSIGNED_BY_ID: string
    DATE_MODIFY: string
    CATEGORY_ID: string
    STAGE_ID: string
  }
  scopes: string[]
  updateStatus?: number
  users?: Record<string, 'Y' | 'N'>
}

async function setup(
  options: { role?: WorkspaceRole; enabled?: boolean; bitrix?: Partial<Bitrix> } = {},
) {
  const pg = await createPgliteDb()
  for (const id of ['ws_a', 'ws_b'])
    await pg.db
      .insert(workspaces)
      .values({ id, name: id, baseCurrency: 'RUB', timezone: 'Europe/Moscow', locale: 'ru' })
  for (const connection of [bitrixConnection(), amoConnection()])
    await pg.db.insert(connections).values({
      id: connection.id,
      workspaceId: 'ws_a',
      kind: 'business',
      position: 0,
      providerKey: connection.providerKey,
      providerVersion: '1',
      displayName: connection.id,
      accountDescriptor: 'acme',
      category: 'crm',
      capabilities: {},
      config: connection.config ?? {},
      status: 'healthy',
    })
  const store = new DrizzleExternalWriteApprovalStore(pg.db as never)

  let clock = AT
  const now = () => new Date(clock)
  const bitrix: Bitrix = {
    deal: {
      ID: '42',
      ASSIGNED_BY_ID: '7',
      DATE_MODIFY: '2026-11-06T10:00:00+03:00',
      CATEGORY_ID: '1',
      STAGE_ID: 'C1:NEW',
    },
    scopes: ['crm', 'user'],
    users: { '7': 'Y', '9': 'Y', '11': 'N' },
    ...options.bitrix,
  }
  const bitrixCalls: Array<{ method: string; path: string; body: unknown }> = []
  const restTransport: RestTransport = async (request: SafeRequest) => {
    const url = request.url
    expect(url.pathname.startsWith(`/rest/${WEBHOOK}/`)).toBe(true)
    const path = url.pathname.slice(`/rest/${WEBHOOK}`.length)
    const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : undefined
    bitrixCalls.push({ method: request.method ?? 'GET', path, body })
    const ok = (result: unknown) => ({
      status: 200,
      headers: {},
      body: { result },
      bytes: 10,
      durationMs: 1,
    })
    switch (path) {
      case '/scope.json':
        return ok(bitrix.scopes)
      case '/crm.deal.get.json':
        return url.searchParams.get('id') === bitrix.deal.ID
          ? ok(bitrix.deal)
          : { status: 400, headers: {}, body: { error: 'NOT_FOUND' }, bytes: 10, durationMs: 1 }
      case '/user.get.json': {
        if (url.searchParams.get('ACTIVE') === 'true')
          return ok(
            Object.entries(bitrix.users ?? {})
              .filter(([, a]) => a === 'Y')
              .map(([ID]) => ({ ID, ACTIVE: true, NAME: `Менеджер`, LAST_NAME: ID })),
          )
        const id = url.searchParams.get('ID') ?? ''
        const active = bitrix.users?.[id]
        return ok(active ? [{ ID: id, ACTIVE: active === 'Y' }] : [])
      }
      case '/crm.deal.update.json': {
        if (bitrix.updateStatus)
          return { status: bitrix.updateStatus, headers: {}, body: null, bytes: 0, durationMs: 1 }
        const fields = (body?.['fields'] ?? {}) as Record<string, unknown>
        bitrix.deal = {
          ...bitrix.deal,
          ...(fields['ASSIGNED_BY_ID'] !== undefined
            ? { ASSIGNED_BY_ID: String(fields['ASSIGNED_BY_ID']) }
            : {}),
          ...(typeof fields['STAGE_ID'] === 'string' ? { STAGE_ID: fields['STAGE_ID'] } : {}),
          DATE_MODIFY: '2026-11-06T12:00:05+03:00',
        }
        return ok(true)
      }
      case '/crm.activity.todo.add.json':
        return ok({ id: 555 })
      case '/crm.activity.get.json':
        return ok({ ID: '555', OWNER_ID: body?.['ownerId'] ?? bitrix.deal.ID, OWNER_TYPE_ID: '2' })
      default:
        return { status: 404, headers: {}, body: null, bytes: 0, durationMs: 1 }
    }
  }

  const amoCalls: AmoRequest[] = []
  const amoTasks = new Map<string, { entity_id: number; entity_type: string }>()
  const amoLead = { pipeline_id: 10, status_id: 100, updated_at: 1_762_400_000 }
  const amoTransport = async (request: AmoRequest): Promise<AmoResponse> => {
    amoCalls.push(request)
    const path = new URL(request.url).pathname
    if (path === '/api/v4/leads/77' && request.method === 'PATCH') {
      const patch = JSON.parse(request.body ?? '{}') as { status_id: number; pipeline_id: number }
      Object.assign(amoLead, patch, { updated_at: amoLead.updated_at + 5 })
      return { status: 200, headers: {}, body: { id: 77 } }
    }
    if (path === '/api/v4/leads/77')
      return {
        status: 200,
        headers: {},
        body: { id: 77, responsible_user_id: 3, ...amoLead },
      }
    if (path === '/api/v4/users/5')
      return { status: 200, headers: {}, body: { id: 5, rights: { is_active: true } } }
    if (path === '/api/v4/account') return { status: 200, headers: {}, body: { id: 1 } }
    if (path === '/api/v4/tasks' && request.method === 'POST') {
      const [task] = JSON.parse(request.body ?? '[]') as Array<{
        entity_id: number
        entity_type: string
      }>
      amoTasks.set('901', task!)
      return { status: 200, headers: {}, body: { _embedded: { tasks: [{ id: 901 }] } } }
    }
    if (path === '/api/v4/tasks/901')
      return { status: 200, headers: {}, body: { id: 901, ...amoTasks.get('901') } }
    return { status: 404, headers: {}, body: null }
  }

  const audits = new Map<string, AuditEntry[]>([
    ['ws_a', []],
    ['ws_b', []],
  ])
  const repoFor = (workspaceId: string) =>
    ({
      workspaceId,
      getConnection: async (id: string) =>
        workspaceId !== 'ws_a'
          ? undefined
          : id === 'conn_b24'
            ? bitrixConnection()
            : id === 'conn_amo'
              ? amoConnection()
              : undefined,
      appendAudit: async (entry: Omit<AuditEntry, 'workspaceId'>) => {
        audits.get(workspaceId)!.push({ ...entry, workspaceId })
      },
      listAudit: async () => audits.get(workspaceId)!,
    }) as unknown as WorkspaceRepository
  const runtime = {
    vault: {
      get: async (_repo: WorkspaceRepository, ref: { connectionId: string }) =>
        ref.connectionId === 'conn_b24'
          ? { token: WEBHOOK }
          : { accessToken: 'amo-long-lived-token' },
    },
    credentialStore: () => ({ load: async () => ({}), save: async () => {} }),
  } as unknown as IntegrationRuntime

  let user = 'owner_a'
  const app = new Hono<Env>()
  app.use('*', async (c, next) => {
    c.set('userId', user)
    await next()
  })
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: { code: error.code, fields: error.fields } }, error.status)
      : c.json({ error: { code: 'INTERNAL', message: String(error) } }, 500),
  )
  registerCrmActionRoutes(app, {
    runtime,
    store: options.enabled === false ? undefined : (store as CrmActionStore),
    restEgress: { allowlist: ['acme.bitrix24.ru'] } as unknown as EgressPolicy,
    restTransport,
    amoTransport,
    now,
    access: async (c, permission = 'workspace.read') => {
      const role = options.role ?? 'owner'
      if (!workspaceRoleHasPermission(role, permission))
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      return { repo: repoFor(c.req.param('workspaceId') ?? ''), role }
    },
  })
  const call = async (method: string, path: string, body?: unknown) => {
    clock += 1_000
    const response = await app.request(path, {
      method,
      ...(body
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  return {
    call,
    bitrix,
    bitrixCalls,
    amoCalls,
    audits,
    pg,
    as: (id: string) => {
      user = id
    },
    advance: (ms: number) => {
      clock += ms
    },
  }
}

const due = '2026-11-08T09:00:00.000Z'
const assign = { kind: 'change_assignee', dealId: '42', responsibleUserId: '9' }
const writes = (calls: Array<{ path: string }>) =>
  calls.filter(
    (c) => c.path === '/crm.deal.update.json' || c.path === '/crm.activity.todo.add.json',
  )

describe('Core #348 reviewed CRM actions', { timeout: 60_000 }, () => {
  it('moves a deal to another stage of its pipeline, in Bitrix24 and amoCRM', async () => {
    const t = await setup()
    const caps = await t.call(
      'GET',
      '/workspaces/ws_a/crm-actions/capabilities?connectionId=conn_b24',
    )
    expect(caps.body['kinds']).toContain('change_stage')
    const pipelines = await t.call(
      'GET',
      '/workspaces/ws_a/crm-actions/pipelines?connectionId=conn_b24',
    )
    expect(pipelines.body['items']).toEqual([
      {
        id: '1',
        name: 'Продажи',
        stages: [
          { id: 'NEW', name: 'Новая', state: null },
          { id: 'PREPARATION', name: 'Подготовка', state: null },
        ],
      },
      { id: 'default', name: 'Общая', stages: [{ id: 'NEW', name: 'Новая', state: null }] },
    ])

    const move = { kind: 'change_stage', dealId: '42', pipelineId: '1', stageId: 'PREPARATION' }
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: move,
    })
    expect(preview.status).toBe(200)
    expect(preview.body['changes']).toEqual([
      { field: 'deal.stage', before: 'NEW', after: 'PREPARATION' },
    ])
    expect(writes(t.bitrixCalls)).toHaveLength(0)
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      { exactPayloadHash: preview.body['exactPayloadHash'], action: move },
    )
    expect(confirm.body).toMatchObject({ status: 'succeeded', verified: true })
    expect(writes(t.bitrixCalls).map((c) => c.body)).toEqual([
      { id: 42, fields: { STAGE_ID: 'C1:PREPARATION' } },
    ])

    // Unknown stage, another pipeline, or the stage it is already on: refused before any write.
    for (const action of [
      { ...move, stageId: 'WON' },
      { ...move, pipelineId: 'default', stageId: 'NEW' },
      move,
    ]) {
      const refused = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
        connectionId: 'conn_b24',
        action,
      })
      expect(refused.status).toBe(409)
    }
    expect(
      (
        await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
          connectionId: 'conn_b24',
          action: { ...move, stageId: 'C1:NEW' },
        })
      ).status,
    ).toBe(422)

    const amo = { kind: 'change_stage', dealId: '77', pipelineId: '10', stageId: '101' }
    const amoPreview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_amo',
      action: amo,
    })
    expect(amoPreview.status).toBe(200)
    const amoConfirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${amoPreview.body['proposalId']}/confirm`,
      { exactPayloadHash: amoPreview.body['exactPayloadHash'], action: amo },
    )
    expect(amoConfirm.body).toMatchObject({ status: 'succeeded', verified: true })
    const patches = t.amoCalls.filter((c) => c.method === 'PATCH')
    expect(patches.map((c) => JSON.parse(c.body!))).toEqual([{ status_id: 101, pipeline_id: 10 }])
  })

  it('Bitrix24: preview writes nothing, confirm sends exactly one update and reads it back', async () => {
    const t = await setup()
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    expect(preview.status).toBe(200)
    expect(preview.body['executed']).toBe(false)
    expect(preview.body['changes']).toEqual([
      { field: 'deal.responsible_user_id', before: '7', after: '9' },
    ])
    expect(writes(t.bitrixCalls)).toHaveLength(0)

    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action: preview.body['action'],
      },
    )
    expect(confirm.status).toBe(200)
    expect(confirm.body).toMatchObject({
      status: 'succeeded',
      verified: true,
      needsReconciliation: false,
    })
    expect(writes(t.bitrixCalls)).toEqual([
      {
        method: 'POST',
        path: '/crm.deal.update.json',
        body: { id: 42, fields: { ASSIGNED_BY_ID: 9 } },
      },
    ])
    expect(t.bitrix.deal.ASSIGNED_BY_ID).toBe('9')

    // A replayed confirmation is refused and sends nothing.
    const replay = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action: preview.body['action'],
      },
    )
    expect(replay.status).toBe(409)
    expect(writes(t.bitrixCalls)).toHaveLength(1)

    const journal = await t.call('GET', '/workspaces/ws_a/crm-actions')
    const items = journal.body['items'] as Array<{
      event: string
      details: Record<string, unknown>
    }>
    expect(items.map((i) => i.event).sort()).toEqual(['executed', 'previewed'])
    expect(items.find((i) => i.event === 'executed')!.details).toMatchObject({
      provider: 'bitrix24',
      kind: 'change_assignee',
      outcome: 'succeeded',
      verified: true,
      providerStatus: 200,
    })
    // The journal never carries the webhook secret.
    expect(JSON.stringify(journal.body)).not.toContain('webhooksecret')
  })

  it('refuses a confirm when the deal changed after the preview, without sending', async () => {
    const t = await setup()
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    t.bitrix.deal = { ...t.bitrix.deal, DATE_MODIFY: '2026-11-06T11:59:00+03:00' }
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action: preview.body['action'],
      },
    )
    expect(confirm.status).toBe(409)
    expect(confirm.body['status']).toBe('blocked')
    expect(writes(t.bitrixCalls)).toHaveLength(0)
  })

  it('refuses an altered action or digest, another person, another workspace and an expired preview', async () => {
    const t = await setup()
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    const id = preview.body['proposalId'] as string
    const hash = preview.body['exactPayloadHash'] as string
    const altered = await t.call('POST', `/workspaces/ws_a/crm-actions/${id}/confirm`, {
      exactPayloadHash: hash,
      action: { ...assign, responsibleUserId: '7' },
    })
    expect(altered.status).toBe(409)
    expect(
      (
        await t.call('POST', `/workspaces/ws_a/crm-actions/${id}/confirm`, {
          exactPayloadHash: 'f'.repeat(64),
          action: assign,
        })
      ).status,
    ).toBe(409)
    expect(
      (
        await t.call('POST', `/workspaces/ws_b/crm-actions/${id}/confirm`, {
          exactPayloadHash: hash,
          action: assign,
        })
      ).status,
    ).toBe(404)
    t.as('admin_b')
    expect(
      (
        await t.call('POST', `/workspaces/ws_a/crm-actions/${id}/confirm`, {
          exactPayloadHash: hash,
          action: assign,
        })
      ).status,
    ).toBe(404)
    t.as('owner_a')
    expect(writes(t.bitrixCalls)).toHaveLength(0)

    const second = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    t.advance(6 * 60_000)
    const late = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${second.body['proposalId']}/confirm`,
      {
        exactPayloadHash: second.body['exactPayloadHash'],
        action: assign,
      },
    )
    expect(late.status).toBe(409)
    expect(writes(t.bitrixCalls)).toHaveLength(0)
  })

  it('needs crm.write, a webhook with the CRM scope, an active user and plain text', async () => {
    const member = await setup({ role: 'member' })
    const denied = await member.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    expect(denied.status).toBe(workspaceRoleHasPermission('member', 'crm.write') ? 200 : 403)

    const noScope = await setup({ bitrix: { scopes: ['user'] } })
    expect(
      (
        await noScope.call('POST', '/workspaces/ws_a/crm-actions/preview', {
          connectionId: 'conn_b24',
          action: assign,
        })
      ).status,
    ).toBe(409)

    const t = await setup()
    const inactive = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: { ...assign, responsibleUserId: '11' },
    })
    expect(inactive.status).toBe(409)
    const injected = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: {
        kind: 'create_task',
        dealId: '42',
        text: 'Позвонить {{secret:token}}',
        dueAt: due,
        responsibleUserId: '9',
      },
    })
    expect(injected.status).toBe(422)
    const past = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: {
        kind: 'create_task',
        dealId: '42',
        text: 'Позвонить',
        dueAt: '2026-11-01T09:00:00.000Z',
        responsibleUserId: '9',
      },
    })
    expect(past.status).toBe(422)
    expect(writes(t.bitrixCalls)).toHaveLength(0)
  })

  it('Bitrix24: a task lands on the deal for the chosen manager', async () => {
    const t = await setup()
    const action = {
      kind: 'create_task',
      dealId: '42',
      text: 'Перезвонить клиенту по счёту',
      dueAt: due,
      responsibleUserId: '9',
    }
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action,
    })
    expect(preview.status).toBe(200)
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action,
      },
    )
    expect(confirm.body).toMatchObject({ status: 'succeeded', verified: true })
    expect(writes(t.bitrixCalls)).toEqual([
      {
        method: 'POST',
        path: '/crm.activity.todo.add.json',
        body: {
          ownerTypeId: 2,
          ownerId: 42,
          deadline: due,
          description: action.text,
          responsibleId: 9,
        },
      },
    ])
    // The task text stays in the CRM; the journal keeps only ids and codes.
    const journal = await t.call('GET', '/workspaces/ws_a/crm-actions')
    expect(JSON.stringify(journal.body)).not.toContain('Перезвонить')
  })

  it('an ambiguous provider answer is unknown, recorded once and never retried', async () => {
    const t = await setup({ bitrix: { updateStatus: 502 } })
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action: assign,
      },
    )
    expect(confirm.status).toBe(200)
    expect(confirm.body).toMatchObject({
      status: 'unknown',
      needsReconciliation: true,
      verified: null,
    })
    expect(writes(t.bitrixCalls)).toHaveLength(1)
  })

  it('a refused provider write is failed, not unknown', async () => {
    const t = await setup({ bitrix: { updateStatus: 403 } })
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action: assign,
      },
    )
    expect(confirm.body).toMatchObject({
      status: 'failed',
      errorCode: 'AUTH_SCOPE_MISSING',
      needsReconciliation: false,
    })
  })

  it('amoCRM: task on a lead, sent once and read back', async () => {
    const t = await setup()
    const action = {
      kind: 'create_task',
      dealId: '77',
      text: 'Связаться после звонка',
      dueAt: due,
      responsibleUserId: '5',
    }
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_amo',
      action,
    })
    expect(preview.status).toBe(200)
    expect(t.amoCalls.filter((c) => c.method)).toHaveLength(0)
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action,
      },
    )
    expect(confirm.body).toMatchObject({ status: 'succeeded', verified: true })
    const posts = t.amoCalls.filter((c) => c.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(JSON.parse(posts[0]!.body!)).toEqual([
      {
        entity_id: 77,
        entity_type: 'leads',
        text: action.text,
        complete_till: Date.parse(due) / 1000,
        responsible_user_id: 5,
      },
    ])
  })

  it('a person can reject a preview, and the routes stay off without the server flag', async () => {
    const t = await setup()
    const preview = await t.call('POST', '/workspaces/ws_a/crm-actions/preview', {
      connectionId: 'conn_b24',
      action: assign,
    })
    expect(
      (await t.call('POST', `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/reject`))
        .status,
    ).toBe(200)
    const confirm = await t.call(
      'POST',
      `/workspaces/ws_a/crm-actions/${preview.body['proposalId']}/confirm`,
      {
        exactPayloadHash: preview.body['exactPayloadHash'],
        action: assign,
      },
    )
    expect(confirm.status).toBe(409)
    expect(writes(t.bitrixCalls)).toHaveLength(0)

    const off = await setup({ enabled: false })
    expect(
      (
        await off.call('POST', '/workspaces/ws_a/crm-actions/preview', {
          connectionId: 'conn_b24',
          action: assign,
        })
      ).status,
    ).toBe(503)
    expect(
      (await off.call('GET', '/workspaces/ws_a/crm-actions/capabilities?connectionId=conn_b24'))
        .body,
    ).toMatchObject({ enabled: false })
  })

  it('lists active CRM users for the picker without writing or storing anything', async () => {
    const t = await setup()
    const users = await t.call('GET', '/workspaces/ws_a/crm-actions/users?connectionId=conn_b24')
    expect(users.status).toBe(200)
    expect(users.body).toEqual({
      available: true,
      items: [
        { id: '7', name: 'Менеджер 7' },
        { id: '9', name: 'Менеджер 9' },
      ],
    })
    expect(writes(t.bitrixCalls)).toHaveLength(0)
    expect(
      (await t.call('GET', '/workspaces/ws_a/crm-actions/users?connectionId=nope')).status,
    ).toBe(404)
    const off = await setup({ enabled: false })
    expect(
      (await off.call('GET', '/workspaces/ws_a/crm-actions/users?connectionId=conn_b24')).status,
    ).toBe(503)
  })
})
