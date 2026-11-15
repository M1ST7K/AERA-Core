import type { CrmAuditEvent, CrmCompany, CrmContact, CrmDeal, CrmRecord } from '@aera/domain'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleCrmStore, MemoryCrmStore, type CrmListQuery, type CrmStore } from './crm-store'
import { createPgliteDb, workspaces, type PgliteDb } from './index'

let db: PgliteDb
let close: () => Promise<void>

beforeAll(async () => {
  ;({ db, close } = await createPgliteDb())
  for (const id of ['ws_a', 'ws_b'])
    await db
      .insert(workspaces)
      .values({ id, name: id, baseCurrency: 'RUB', timezone: 'UTC', locale: 'ru-RU' })
}, 180_000)
afterAll(() => close(), 60_000)

const at = (n: number) => new Date(Date.UTC(2026, 9, 22, 12, 0, n)).toISOString()

const base = (workspaceId: string, id: string, n: number) => ({
  id,
  workspaceId,
  ownerUserId: n % 2 ? 'user_1' : null,
  properties: {},
  tagIds: [],
  version: 1,
  createdAt: at(n),
  updatedAt: at(n % 3),
  createdBy: 'user_1',
  updatedBy: 'user_1',
  deletedAt: null,
})

const company = (ws: string, id: string, name: string, n: number): CrmCompany => ({
  ...base(ws, id, n),
  objectType: 'company',
  name,
  domain: `${name.toLowerCase()}.ru`,
  industry: null,
  phone: null,
})

const contact = (ws: string, id: string, first: string, n: number): CrmContact => ({
  ...base(ws, id, n),
  objectType: 'contact',
  firstName: first,
  lastName: null,
  email: `${first.toLowerCase()}@x.ru`,
  phone: null,
  jobTitle: null,
  primaryCompanyId: null,
})

const audit = (ws: string, record: CrmRecord, n: number): CrmAuditEvent => ({
  id: `cae_${record.id}_${n}`,
  workspaceId: ws,
  at: at(n),
  actorId: 'user_1',
  origin: 'user',
  correlationId: null,
  action: 'created',
  objectType: record.objectType,
  objectId: record.id,
  before: null,
  after: { name: 'x' },
})

async function scenario(store: CrmStore, prefix: string) {
  const ws = `ws_a`
  const ids = (s: string) => `${prefix}${s}`
  const names = ['beta', 'Alpha', 'gamma', 'delta', 'Epsilon', 'zeta', 'Eta']
  for (const [i, name] of names.entries()) {
    const record = company(ws, ids(`co_${i}`), name, i)
    await store.insertRecord(record, [audit(ws, record, i)])
  }
  // Another workspace never leaks into ws_a.
  const foreign = company('ws_b', ids('co_foreign'), 'Alpha', 1)
  await store.insertRecord(foreign, [audit('ws_b', foreign, 1)])

  const pages: string[][] = []
  for (const sort of ['name', 'updatedAt', 'createdAt'] as const)
    for (const direction of ['asc', 'desc'] as const) {
      let cursor: string | undefined
      const seen: string[] = []
      do {
        const query: CrmListQuery = { sort, direction, limit: 3, ...(cursor ? { cursor } : {}) }
        const page = await store.listRecords(ws, 'company', query)
        seen.push(...page.items.map((r) => r.id.replace(prefix, '')))
        cursor = page.nextCursor ?? undefined
      } while (cursor)
      pages.push(seen)
    }

  const searched = await store.listRecords(ws, 'company', {
    sort: 'name',
    direction: 'asc',
    limit: 10,
    q: 'ALPH',
  })
  const owned = await store.listRecords(ws, 'company', {
    sort: 'name',
    direction: 'asc',
    limit: 10,
    ownerUserId: null,
  })

  const person = contact(ws, ids('ct_1'), 'Ann', 1)
  await store.insertRecord(person, [audit(ws, person, 1)])
  const first = await store.insertRecord(contact(ws, ids('ct_2'), 'Bob', 2), [], {
    scope: 's',
    key: 'k',
  })
  const replay = await store.insertRecord(contact(ws, ids('ct_3'), 'Bob', 3), [], {
    scope: 's',
    key: 'k',
  })

  const updated = await store.updateRecord(
    { ...person, firstName: 'Anna', version: 2, updatedAt: at(9) },
    1,
    [],
  )
  const conflict = await store.updateRecord({ ...person, version: 2 }, 1, [])

  const tag = await store.insertTag(
    { id: ids('tag_1'), workspaceId: ws, name: 'VIP', color: null, createdAt: at(1) },
    [],
  )
  const sameTag = await store.insertTag(
    { id: ids('tag_2'), workspaceId: ws, name: 'vip', color: null, createdAt: at(2) },
    [],
  )
  const current = (await store.getRecord(ws, 'contact', person.id))!
  await store.updateRecord({ ...current, tagIds: [tag.id], version: 3 }, 2, [])
  const byTag = await store.listRecords(ws, 'contact', {
    sort: 'name',
    direction: 'asc',
    limit: 10,
    tagId: tag.id,
  })

  const association = {
    id: ids('asc_1'),
    workspaceId: ws,
    fromType: 'contact',
    fromId: person.id,
    toType: 'company',
    toId: ids('co_1'),
    label: null,
    createdAt: at(3),
    createdBy: 'user_1',
    deletedAt: null,
  }
  const linked = await store.insertAssociation(association, [])
  const reversed = await store.insertAssociation(
    {
      ...association,
      id: ids('asc_2'),
      fromType: 'company',
      fromId: ids('co_1'),
      toType: 'contact',
      toId: person.id,
    },
    [],
  )
  const associatedContacts = await store.listRecords(ws, 'contact', {
    sort: 'name',
    direction: 'asc',
    limit: 10,
    associatedWith: { type: 'company', id: ids('co_1') },
  })

  await store.insertPipeline(
    {
      id: ids('pl_1'),
      workspaceId: ws,
      name: 'Sales',
      position: 0,
      isDefault: true,
      archivedAt: null,
      createdAt: at(1),
      updatedAt: at(1),
    },
    [
      {
        id: ids('stg_1'),
        workspaceId: ws,
        pipelineId: ids('pl_1'),
        name: 'New',
        position: 0,
        kind: 'open',
        probability: 10,
        forecastCategory: 'pipeline',
        createdAt: at(1),
        updatedAt: at(1),
      },
    ],
    [],
  )
  const deal = (n: number, amount: number | null, date: string | null): CrmDeal => ({
    ...base(ws, ids(`dl_${n}`), n),
    objectType: 'deal',
    name: `Deal ${n}`,
    pipelineId: ids('pl_1'),
    stageId: ids('stg_1'),
    amountMinor: amount,
    currency: 'RUB',
    amountSource: 'manual',
    expectedCloseDate: date,
    stageChangedAt: at(n),
    closedAt: null,
  })
  await store.insertRecord(deal(1, 5000, '2026-11-01'), [])
  await store.insertRecord(deal(2, null, null), [])
  await store.insertRecord(deal(3, 100, '2026-10-30'), [])
  const byAmount = await store.listRecords(ws, 'deal', {
    sort: 'amount',
    direction: 'desc',
    limit: 2,
  })
  const byAmountRest = await store.listRecords(ws, 'deal', {
    sort: 'amount',
    direction: 'desc',
    limit: 2,
    cursor: byAmount.nextCursor!,
  })
  const byClose = await store.listRecords(ws, 'deal', {
    sort: 'expectedCloseDate',
    direction: 'asc',
    limit: 10,
  })

  const history = await store.listAudit(ws, {
    refs: [
      { objectType: 'company', objectId: ids('co_1') },
      { objectType: 'contact', objectId: person.id },
    ],
    limit: 1,
  })
  const historyRest = await store.listAudit(ws, {
    refs: [
      { objectType: 'company', objectId: ids('co_1') },
      { objectType: 'contact', objectId: person.id },
    ],
    limit: 5,
    cursor: history.nextCursor!,
  })
  const strip = (id: string) => id.replace(prefix, '')

  return {
    pages,
    searched: searched.items.map((r) => strip(r.id)),
    owned: owned.items.map((r) => strip(r.id)),
    replay: [first.kind, replay.kind, strip(replay.record.id)],
    updated:
      updated.kind === 'ok'
        ? [updated.record.version, (updated.record as CrmContact).firstName]
        : null,
    conflict: conflict.kind,
    tags: [strip(tag.id), strip(sameTag.id)],
    byTag: byTag.items.map((r) => [strip(r.id), r.tagIds.map(strip)]),
    associations: [linked.created, reversed.created, strip(reversed.association.id)],
    associatedContacts: associatedContacts.items.map((r) => strip(r.id)),
    byAmount: [...byAmount.items, ...byAmountRest.items].map((r) => strip(r.id)),
    byClose: byClose.items.map((r) => strip(r.id)),
    totals: (await store.dealTotals(ws, { currency: 'RUB' }))
      .map((row) => ({ ...row, stageId: strip(row.stageId) }))
      .sort((a, b) => String(a.ownerUserId).localeCompare(String(b.ownerUserId))),
    since: (
      await store.listRecords(ws, 'deal', {
        sort: 'updatedAt',
        direction: 'asc',
        limit: 10,
        updatedSince: at(2),
      })
    ).items.map((r) => strip(r.id)),
    history: [...history.items, ...historyRest.items].map((e) => strip(e.id)),
    foreignVisible: Boolean(await store.getRecord('ws_a', 'company', ids('co_foreign'))),
  }
}

describe('CRM store parity (PostgreSQL vs memory)', () => {
  it('returns the same pages, filters, conflicts and replays', async () => {
    const pg = await scenario(new DrizzleCrmStore(db), 'p_')
    const memory = await scenario(new MemoryCrmStore(), 'm_')
    expect(pg).toEqual(memory)
    expect(pg.pages[0]).toEqual(['co_1', 'co_0', 'co_3', 'co_4', 'co_6', 'co_2', 'co_5'])
    expect(pg.replay).toEqual(['ok', 'replay', 'ct_2'])
    expect(pg.conflict).toBe('conflict')
    expect(pg.byAmount).toEqual(['dl_1', 'dl_3', 'dl_2'])
    expect(pg.byClose).toEqual(['dl_3', 'dl_1', 'dl_2'])
    // Unknown amounts are counted but never summed as zero-valued money.
    expect(pg.totals.reduce((sum, row) => sum + row.count, 0)).toBe(3)
    expect(pg.totals.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(5100)
    expect(pg.since).toContain('dl_2')
    expect(pg.since).not.toContain('dl_1')
    expect(pg.foreignVisible).toBe(false)
  })

  it('finds formatted contact phones with the same digits and does not hide duplicates', async () => {
    for (const [store, prefix] of [
      [new DrizzleCrmStore(db), 'p_phone_'],
      [new MemoryCrmStore(), 'm_phone_'],
    ] as const) {
      const first = { ...contact('ws_a', prefix + 'first', 'First', 1), phone: '+7 (999) 000-11-22' }
      const otherTenant = { ...contact('ws_b', prefix + 'other', 'Other', 2), phone: '+7 999 000 11 22' }
      await store.insertRecord(first, [])
      await store.insertRecord(otherTenant, [])
      // Same last ten digits, different international prefix: must NOT cross-link.
      const foreignPrefix = { ...contact('ws_a', prefix + 'international', 'Intl', 4), phone: '+44 7999 000 11 22' }
      await store.insertRecord(foreignPrefix, [])
      const query = { sort: 'updatedAt' as const, direction: 'desc' as const,
        limit: 2, phoneDigits: '79990001122' }
      const unique = await store.listRecords('ws_a', 'contact', query)
      expect(unique.items.map((record) => record.id)).toEqual([first.id])
      const duplicate = { ...contact('ws_a', prefix + 'second', 'Second', 3), phone: '8-999-000-11-22' }
      await store.insertRecord(duplicate, [])
      const ambiguous = await store.listRecords('ws_a', 'contact', query)
      expect(ambiguous.items.map((record) => record.id).sort()).toEqual([first.id, duplicate.id].sort())
      const short = await store.listRecords('ws_a', 'contact', { ...query, phoneDigits: '1122' })
      expect(short.items).toHaveLength(0)
    }
  })

  it('keeps the CRM audit trail append-only', async () => {
    const failure = (query: ReturnType<typeof sql>) =>
      db.execute(query).then(
        () => 'allowed',
        (error: { cause?: { message?: string } }) => error.cause?.message ?? 'unknown',
      )
    expect(await failure(sql`update crm_audit_events set action = 'x'`)).toMatch(/append-only/)
    expect(await failure(sql`delete from crm_audit_events`)).toMatch(/append-only/)
  })
})
