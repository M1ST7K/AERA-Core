import { DEFAULT_SLA_TARGETS } from '@aera/domain'
import { afterAll, describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import {
  DrizzleServiceDeskStore,
  MemoryServiceDeskStore,
  type ServiceDeskStore,
  type StoredTicket,
} from './service-store'
import { DrizzleTenantStore } from './store'

const WS = 'ws_parity'
const T0 = Date.parse('2026-10-22T09:00:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()

const pg = await createPgliteDb()
const tenants = new DrizzleTenantStore(pg.db as never)
await tenants
  .createOwnedWorkspace(
    { id: WS, name: 'Parity', baseCurrency: 'RUB', timezone: 'UTC', locale: 'ru-RU' } as never,
    'usr_parity',
  )
  .catch(() => undefined)

afterAll(() => pg.close())

function ticket(id: string, minutes: number, extra: Partial<StoredTicket> = {}) {
  return {
    id,
    workspaceId: WS,
    subject: `Тикет ${id}`,
    description: '',
    status: 'new' as const,
    priority: 'normal' as const,
    channel: 'manual' as const,
    assigneeUserId: null,
    contactId: null,
    companyId: null,
    sourceFormId: null,
    tags: [],
    tagsOrigin: null,
    topicId: null,
    slaPolicyId: null,
    firstResponseDueAt: at(minutes + 60),
    resolutionDueAt: at(minutes + 600),
    firstRespondedAt: null,
    solvedAt: null,
    closedAt: null,
    slaPausedAt: null,
    slaPausedMinutes: 0,
    createdBy: null,
    createdAt: at(minutes),
    updatedAt: at(minutes),
    ...extra,
  }
}

const event = (id: string, ticketId: string, minutes: number) => ({
  id,
  workspaceId: WS,
  ticketId,
  kind: 'created' as const,
  actorId: null,
  origin: 'system' as const,
  correlationId: null,
  body: null,
  data: {},
  at: at(minutes),
})

async function scenario(store: ServiceDeskStore, prefix: string) {
  const ids = [0, 1, 2, 3].map((index) => `tkt_${prefix}${index}`)
  for (const [index, id] of ids.entries())
    await store.createTicket(ticket(id, index * 10), event(`tke_${id}`, id, index * 10), null)
  const repeat = await store.createTicket(
    ticket(`tkt_${prefix}x`, 0),
    event(`tke_${prefix}x`, `tkt_${prefix}x`, 0),
    'k1',
  )
  const again = await store.createTicket(
    ticket(`tkt_${prefix}y`, 0),
    event(`tke_${prefix}y`, `tkt_${prefix}y`, 0),
    'k1',
  )
  const updated = await store.updateTicket(
    WS,
    ids[1]!,
    1,
    { status: 'solved', solvedAt: at(15) },
    [],
    at(15),
  )
  const stale = await store.updateTicket(WS, ids[1]!, 1, { status: 'open' }, [], at(16))
  const pages: number[][] = []
  let cursor: string | undefined
  do {
    const page = await store.listTickets(WS, {
      sort: 'due_asc',
      limit: 2,
      now: at(0),
      ...(cursor ? { cursor } : {}),
    })
    pages.push(page.items.map((item) => item.number))
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  const policy = await store.createPolicy({
    id: `sla_${prefix}`,
    workspaceId: WS,
    name: 'A',
    isDefault: true,
    targets: DEFAULT_SLA_TARGETS,
    hours: null,
    pauseOnPending: false,
    createdAt: at(0),
    updatedAt: at(0),
  })
  const second = await store.createPolicy({
    id: `sla_${prefix}2`,
    workspaceId: WS,
    name: 'B',
    isDefault: true,
    targets: DEFAULT_SLA_TARGETS,
    hours: null,
    pauseOnPending: false,
    createdAt: at(1),
    updatedAt: at(1),
  })
  return {
    numbers: repeat.ticket.number,
    idempotent: again.created === false && again.ticket.id === repeat.ticket.id,
    updated: updated.kind,
    stale: stale.kind,
    pages,
    breachedAt700: (
      await store.listTickets(WS, {
        sort: 'created_desc',
        limit: 10,
        now: at(700),
        sla: 'breached',
      })
    ).items.map((item) => item.number),
    atRiskAt560: (
      await store.listTickets(WS, { sort: 'created_desc', limit: 10, now: at(560), sla: 'at_risk' })
    ).items.map((item) => item.number),
    counts: await store.countTickets(WS, at(700)),
    search: (
      await store.listTickets(WS, { sort: 'updated_desc', limit: 10, now: at(0), q: '#1002' })
    ).items.map((item) => item.number),
    defaults: (await store.listPolicies(WS)).map((item) => [item.id === policy.id, item.isDefault]),
    secondDefault: second.isDefault,
    responses: await store.firstResponseMinutes(WS, at(0)),
  }
}

describe('service desk store parity', () => {
  it('memory and PostgreSQL answer the same', async () => {
    const memory = await scenario(new MemoryServiceDeskStore(), 'm')
    const postgres = await scenario(new DrizzleServiceDeskStore(pg.db as never), 'p')
    expect(postgres).toEqual(memory)
    expect(memory).toMatchObject({
      numbers: 1005,
      idempotent: true,
      updated: 'ok',
      stale: 'conflict',
      pages: [[1001, 1005], [1002, 1003], [1004]],
      defaults: [
        [true, false],
        [false, true],
      ],
    })
    expect(memory.breachedAt700).toEqual([1004, 1003, 1005, 1001])
  })
})
