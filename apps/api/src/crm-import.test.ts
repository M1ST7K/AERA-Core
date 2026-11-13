import type { AmoRequest, AmoResponse } from '@aera/connector-amocrm'
import {
  parseRestConfig,
  type EgressPolicy,
  type RestTransport,
  type SafeRequest,
} from '@aera/connector-rest'
import { MemoryNativeRecordsStore } from '@aera/db'
import {
  workspaceRoleHasPermission,
  type Connection,
  type NativeCommandContext,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { registerCrmImportRoutes } from './crm-import'
import { HttpError, type Env } from './http'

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
    displayName: 'Битрикс24',
    config: {
      ...(parsed.value as unknown as Record<string, unknown>),
      pipelineCatalog: [
        {
          id: 'default',
          name: 'Общая',
          stages: [
            { id: 'NEW', name: 'Новая', order: 10 },
            { id: 'WON', name: 'Успешна', order: 20, state: 'won' },
          ],
        },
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
    displayName: 'amoCRM',
    config: {
      subdomain: 'acme',
      zone: 'amocrm.ru',
      currency: 'RUB',
      pipelineCatalog: [
        {
          id: '10',
          name: 'Воронка',
          stages: [
            { id: '100', name: 'Первичный контакт', order: 0 },
            { id: '142', name: 'Успешно', order: 1, state: 'won' },
          ],
        },
      ],
    },
    health: { status: 'healthy' },
  }) as unknown as Connection

function setup(role: WorkspaceRole = 'owner') {
  const records = new MemoryNativeRecordsStore()
  const bitrixPaths: string[] = []
  const restTransport: RestTransport = async (request: SafeRequest) => {
    const path = request.url.pathname.slice(`/rest/${WEBHOOK}`.length)
    bitrixPaths.push(`${request.method ?? 'GET'} ${path}`)
    const start = Number(request.url.searchParams.get('start') ?? '0')
    const rows: Record<string, unknown[]> = {
      '/crm.company.list.json': [{ ID: '5', TITLE: 'ООО Ромашка' }],
      '/crm.contact.list.json': [
        {
          ID: '7',
          NAME: 'Анна',
          LAST_NAME: 'Петрова',
          PHONE: [{ VALUE: '+7 900 111-22-33', VALUE_TYPE: 'WORK' }],
          EMAIL: [{ VALUE: 'Anna@Example.ru' }],
          COMPANY_ID: '5',
        },
        { ID: '8', NAME: '', LAST_NAME: '' },
      ],
      '/crm.deal.list.json': [
        {
          ID: '42',
          TITLE: 'Поставка',
          OPPORTUNITY: '15000.50',
          CURRENCY_ID: 'RUB',
          CATEGORY_ID: '0',
          STAGE_ID: 'WON',
          CONTACT_ID: '7',
          COMPANY_ID: '5',
        },
        { ID: '43', TITLE: 'Без воронки', CATEGORY_ID: '9', STAGE_ID: 'C9:NEW' },
      ],
    }
    const list = start === 0 ? (rows[path] ?? null) : []
    if (!list) return { status: 404, headers: {}, body: null, bytes: 0, durationMs: 1 }
    return { status: 200, headers: {}, body: { result: list }, bytes: 10, durationMs: 1 }
  }

  const amoTransport = async (request: AmoRequest): Promise<AmoResponse> => {
    const url = new URL(request.url)
    if ((request.method ?? 'GET') !== 'GET') return { status: 405, headers: {}, body: null }
    if (url.searchParams.get('page') !== '1') return { status: 204, headers: {}, body: null }
    const phone = (value: string) => ({ field_code: 'PHONE', values: [{ value }] })
    const email = (value: string) => ({ field_code: 'EMAIL', values: [{ value }] })
    switch (url.pathname) {
      case '/api/v4/companies':
        return {
          status: 200,
          headers: {},
          body: { _embedded: { companies: [{ id: 1, name: 'ИП Иванов' }] } },
        }
      case '/api/v4/contacts':
        return {
          status: 200,
          headers: {},
          body: {
            _embedded: {
              contacts: [
                {
                  id: 2,
                  name: 'Иван Иванов',
                  custom_fields_values: [phone('+79001234567'), email('ivan@example.ru')],
                  _embedded: { companies: [{ id: 1 }] },
                },
              ],
            },
          },
        }
      case '/api/v4/leads':
        return {
          status: 200,
          headers: {},
          body: {
            _embedded: {
              leads: [
                {
                  id: 3,
                  name: 'Заказ',
                  price: 9900,
                  pipeline_id: 10,
                  status_id: 142,
                  _embedded: { contacts: [{ id: 2, is_main: true }], companies: [{ id: 1 }] },
                },
              ],
            },
          },
        }
      default:
        return { status: 404, headers: {}, body: null }
    }
  }

  const connections = [bitrixConnection(), amoConnection()]
  const repo = {
    workspaceId: 'ws_a',
    listConnections: async () => connections,
    getConnection: async (id: string) => connections.find((item) => item.id === id),
    getWorkspace: async () => ({ id: 'ws_a', baseCurrency: 'RUB' }),
  } as unknown as WorkspaceRepository
  const runtime = {
    vault: {
      get: async (_repo: WorkspaceRepository, ref: { connectionId: string }) =>
        ref.connectionId === 'conn_b24' ? { token: WEBHOOK } : { accessToken: 'amo-token' },
    },
    credentialStore: () => ({ load: async () => ({}), save: async () => {} }),
  } as unknown as IntegrationRuntime

  const app = new Hono<Env>()
  app.use('*', async (c, next) => {
    c.set('userId', 'owner_a')
    await next()
  })
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status)
      : c.json({ error: { code: 'INTERNAL', message: String(error) } }, 500),
  )
  registerCrmImportRoutes(app, {
    runtime,
    records,
    restEgress: { allowlist: ['acme.bitrix24.ru'] } as unknown as EgressPolicy,
    restTransport,
    amoTransport,
    now: () => new Date('2026-11-12T12:00:00.000Z'),
    access: async (_c, permission = 'workspace.read') => {
      if (!workspaceRoleHasPermission(role, permission))
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      return { repo, role }
    },
  })
  const call = async (method: string, body?: unknown) => {
    const response = await app.request('/workspaces/ws_a/crm-import', {
      method,
      ...(body
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  const list = async (object: 'pipeline' | 'company' | 'contact' | 'deal') => {
    const ctx: NativeCommandContext = {
      now: '2026-11-12T12:00:00.000Z',
      actorId: 'owner_a',
      origin: 'user',
      confirmed: true,
      correlationId: null,
      idempotencyKey: null,
      route: 'test',
      bodyHash: 'test',
      activeMemberIds: [],
      allocateId: (prefix) => `${prefix}_x`,
    }
    const result = await records.run(
      'ws_a',
      {
        type: 'list',
        object,
        query: {
          limit: 100,
          cursor: null,
          sort: null,
          q: '',
          ownerId: null,
          pipelineId: null,
          stageId: null,
          companyId: null,
          contactId: null,
          tag: null,
          archived: null,
          deleted: false,
          viewId: null,
        },
      },
      ctx,
    )
    return result.kind === 'list' ? (result.body.items as Array<Record<string, unknown>>) : []
  }
  return { call, list, bitrixPaths }
}

describe('import from amoCRM and Bitrix24 into AERA CRM', () => {
  it('lists the CRMs that can be moved over', async () => {
    const t = setup()
    const listed = await t.call('GET')
    expect(listed.status).toBe(200)
    expect(listed.body['sources']).toEqual([
      { connectionId: 'conn_b24', provider: 'bitrix24', name: 'Битрикс24' },
      { connectionId: 'conn_amo', provider: 'amocrm', name: 'amoCRM' },
    ])
    expect(listed.body['job']).toBeNull()
  })

  it('moves Bitrix24 companies, contacts and deals, and a second run adds nothing', async () => {
    const t = setup()
    const started = await t.call('POST', { connectionId: 'conn_b24' })
    expect(started.status).toBe(202)
    const job = started.body['job'] as Record<string, unknown>
    expect(job['status']).toBe('done')
    expect(job['counts']).toEqual({ pipelines: 1, companies: 1, contacts: 1, deals: 1, skipped: 1 })
    // Reads only; nothing is written to the source.
    expect(
      t.bitrixPaths.every((line) => line.startsWith('GET /crm.') && line.includes('.list.json')),
    ).toBe(true)

    const [pipeline] = await t.list('pipeline')
    expect(pipeline?.['name']).toBe('Общая (Битрикс24)')
    const stages = pipeline?.['stages'] as Array<Record<string, unknown>>
    expect(stages.map((stage) => [stage['name'], stage['kind']])).toEqual([
      ['Новая', 'open'],
      ['Успешна', 'won'],
    ])
    const [company] = await t.list('company')
    const [contact] = await t.list('contact')
    expect(contact).toMatchObject({
      displayName: 'Анна Петрова',
      phone: expect.stringContaining('900'),
      email: 'anna@example.ru',
      companyId: company?.['id'],
    })
    const [deal] = await t.list('deal')
    expect(deal).toMatchObject({
      name: 'Поставка',
      amountMinor: 1_500_050,
      currency: 'RUB',
      stageId: stages[1]?.['id'],
      contactId: contact?.['id'],
      companyId: company?.['id'],
    })

    const again = await t.call('POST', { connectionId: 'conn_b24' })
    expect((again.body['job'] as Record<string, unknown>)['status']).toBe('done')
    expect(await t.list('company')).toHaveLength(1)
    expect(await t.list('contact')).toHaveLength(1)
    expect(await t.list('deal')).toHaveLength(1)
    expect(await t.list('pipeline')).toHaveLength(1)
  })

  it('moves amoCRM leads with their contact, company, phone and email', async () => {
    const t = setup()
    const started = await t.call('POST', { connectionId: 'conn_amo' })
    expect((started.body['job'] as Record<string, unknown>)['counts']).toEqual({
      pipelines: 1,
      companies: 1,
      contacts: 1,
      deals: 1,
      skipped: 0,
    })
    const [contact] = await t.list('contact')
    expect(contact).toMatchObject({ displayName: 'Иван Иванов', email: 'ivan@example.ru' })
    const [deal] = await t.list('deal')
    expect(deal).toMatchObject({ name: 'Заказ', amountMinor: 990_000, contactId: contact?.['id'] })
  })

  it('lets only owners and admins start a move', async () => {
    const t = setup('member')
    const started = await t.call('POST', { connectionId: 'conn_b24' })
    expect(started.status).toBe(403)
    expect(await t.list('deal')).toHaveLength(0)
  })

  it('refuses an unknown connection', async () => {
    const t = setup()
    expect((await t.call('POST', { connectionId: 'conn_nope' })).status).toBe(404)
  })
})
