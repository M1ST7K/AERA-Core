import type { AuthSessionDto } from '@aera/contracts'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let clock: Date

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}/crm`
const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  ...extra,
})

beforeEach(async () => {
  clock = new Date('2026-10-22T12:00:00.000Z')
  ctx = await bootstrapDemoApi({ now: () => clock })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

// Response bodies are asserted field by field; the test does not restate every DTO type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function call(
  method: string,
  path: string,
  body?: unknown,
  token = owner,
  extra: Record<string, string> = {},
) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: headers(token, extra),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

async function member(id: string, role: 'admin' | 'member' = 'member') {
  const at = clock.toISOString()
  await ctx.auth.store.ensureUser({
    id,
    email: `${id}@aera.invalid`,
    displayName: id,
    createdAt: at,
    emailVerifiedAt: at,
  })
  await ctx.runtime.store.addMembership({ workspaceId: DEMO_WORKSPACE_ID, userId: id, role })
  return (await ctx.auth.issueSession(id, 'test')).accessToken
}

const tick = () => {
  clock = new Date(clock.getTime() + 1000)
}

describe('native CRM records', () => {
  it('creates the default pipeline on first read, in the workspace language', async () => {
    const { status, body } = await call('GET', '/pipelines')
    expect(status).toBe(200)
    expect(body.pipelines).toHaveLength(1)
    const [pipeline] = body.pipelines
    expect(pipeline.isDefault).toBe(true)
    expect(pipeline.stages.map((s: Json) => s.kind)).toEqual([
      'open',
      'open',
      'open',
      'open',
      'won',
      'lost',
    ])
    expect(pipeline.stages[4].forecastCategory).toBe('closed_won')
    // A second read does not create another one.
    expect((await call('GET', '/pipelines')).body.pipelines).toHaveLength(1)
  })

  it('creates, reads, updates with a version and keeps the audit trail', async () => {
    const company = await call('POST', '/companies', {
      name: 'Ромашка',
      domain: 'https://www.Romashka.ru/about',
    })
    expect(company.status).toBe(201)
    expect(company.body.record.id).toMatch(/^co_/)
    expect(company.body.record.domain).toBe('romashka.ru')
    const contact = await call('POST', '/contacts', {
      firstName: 'Анна',
      lastName: 'Петрова',
      email: 'Anna@Romashka.ru',
      primaryCompanyId: company.body.record.id,
    })
    expect(contact.status).toBe(201)
    const record = contact.body.record
    expect(record).toMatchObject({
      objectType: 'contact',
      email: 'anna@romashka.ru',
      displayName: 'Анна Петрова',
      version: 1,
      ownerUserId: expect.any(String),
    })

    tick()
    const stale = await call('PATCH', `/contacts/${record.id}`, {
      expectedVersion: 1,
      jobTitle: 'CEO',
    })
    expect(stale.status).toBe(200)
    expect(stale.body.record.version).toBe(2)
    const conflict = await call('PATCH', `/contacts/${record.id}`, {
      expectedVersion: 1,
      jobTitle: 'CFO',
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('VERSION_CONFLICT')

    const history = await call('GET', `/contacts/${record.id}/history`)
    expect(history.body.items.map((e: Json) => e.action)).toEqual(['updated', 'created'])
    expect(history.body.items[0]).toMatchObject({
      origin: 'user',
      before: { jobTitle: null },
      after: { jobTitle: 'CEO' },
    })
  })

  it('rejects invalid input with field codes and unknown keys', async () => {
    const response = await call('POST', '/contacts', { email: 'not-an-email', secret: 1 })
    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('VALIDATION_FAILED')
    expect(response.body.error.fields).toMatchObject({ email: 'INVALID', secret: 'UNKNOWN' })
    const deal = await call('POST', '/deals', { name: 'X', amountMinor: 10.5 })
    expect(deal.body.error.fields.amountMinor).toBe('INVALID')
  })

  it('keeps unknown amount as null and moves deals between stages with close state', async () => {
    const pipelines = (await call('GET', '/pipelines')).body.pipelines
    const stages = pipelines[0].stages
    const deal = await call('POST', '/deals', { name: 'Пилот' })
    expect(deal.status).toBe(201)
    expect(deal.body.record).toMatchObject({
      amountMinor: null,
      currency: 'RUB',
      stageId: stages[0].id,
      closedAt: null,
    })
    tick()
    const won = await call('POST', `/deals/${deal.body.record.id}/stage`, {
      stageId: stages[4].id,
      expectedVersion: 1,
    })
    expect(won.status).toBe(200)
    expect(won.body.record.closedAt).toBe(clock.toISOString())
    const history = await call('GET', `/deals/${deal.body.record.id}/history`)
    expect(history.body.items[0]).toMatchObject({
      action: 'stage_changed',
      before: { stageId: stages[0].id },
      after: { stageId: stages[4].id },
    })
    tick()
    const reopened = await call('PATCH', `/deals/${deal.body.record.id}`, {
      expectedVersion: 2,
      stageId: stages[1].id,
    })
    expect(reopened.body.record.closedAt).toBeNull()

    const foreign = await call('POST', '/pipelines', {
      name: 'Партнёры',
      stages: [{ name: 'Новый' }, { name: 'Готово', kind: 'won' }],
    })
    expect(foreign.status).toBe(201)
    const wrong = await call('PATCH', `/deals/${deal.body.record.id}`, {
      expectedVersion: 3,
      pipelineId: pipelines[0].id,
      stageId: foreign.body.pipeline.stages[0].id,
    })
    expect(wrong.body.error.fields.stageId).toBe('STAGE_NOT_IN_PIPELINE')
  })

  it('paginates by cursor, sorts, searches and filters', async () => {
    for (const name of ['Бета', 'Альфа', 'Гамма', 'Дельта', 'Эпсилон']) {
      await call('POST', '/companies', { name })
      tick()
    }
    const first = await call('GET', '/companies?sort=name&limit=2')
    expect(first.body.items.map((r: Json) => r.name)).toEqual(['Альфа', 'Бета'])
    const second = await call('GET', `/companies?sort=name&limit=2&cursor=${first.body.nextCursor}`)
    expect(second.body.items.map((r: Json) => r.name)).toEqual(['Гамма', 'Дельта'])
    const third = await call('GET', `/companies?sort=name&limit=2&cursor=${second.body.nextCursor}`)
    expect(third.body.items.map((r: Json) => r.name)).toEqual(['Эпсилон'])
    expect(third.body.nextCursor).toBeNull()

    const recent = await call('GET', '/companies?limit=1')
    expect(recent.body.items[0].name).toBe('Эпсилон')
    expect((await call('GET', '/companies?q=ГАМ')).body.items).toHaveLength(1)
    expect((await call('GET', '/companies?sort=amount')).status).toBe(400)
    expect((await call('GET', '/companies?limit=500')).status).toBe(400)
  })

  it('soft deletes and restores; deleted records leave lists and associations', async () => {
    const company = (await call('POST', '/companies', { name: 'Альфа' })).body.record
    const contact = (await call('POST', '/contacts', { firstName: 'Иван' })).body.record
    const link = await call('POST', '/associations', {
      from: { type: 'contact', id: contact.id },
      to: { type: 'company', id: company.id },
      label: 'Директор',
    })
    expect(link.status).toBe(201)
    expect(
      (
        await call('POST', '/associations', {
          from: { type: 'company', id: company.id },
          to: { type: 'contact', id: contact.id },
        })
      ).status,
    ).toBe(200)
    const card = await call('GET', `/contacts/${contact.id}`)
    expect(card.body.associations).toEqual([
      expect.objectContaining({ objectType: 'company', displayName: 'Альфа', label: 'Директор' }),
    ])
    const filtered = await call(
      'GET',
      `/contacts?associatedType=company&associatedId=${company.id}`,
    )
    expect(filtered.body.items.map((r: Json) => r.id)).toEqual([contact.id])

    const removed = await call('DELETE', `/companies/${company.id}`)
    expect(removed.status).toBe(200)
    expect((await call('GET', '/companies')).body.items).toHaveLength(0)
    expect((await call('GET', '/companies?deleted=only')).body.items).toHaveLength(1)
    expect((await call('GET', `/contacts/${contact.id}`)).body.associations).toEqual([])
    const restored = await call('POST', `/companies/${company.id}/restore`)
    expect(restored.body.record.deletedAt).toBeNull()
    expect((await call('GET', '/companies')).body.items).toHaveLength(1)
  })

  it('replays a create with the same idempotency key', async () => {
    const extra = { 'idempotency-key': 'create-contact-0001' }
    const first = await call('POST', '/contacts', { firstName: 'Олег' }, owner, extra)
    const again = await call('POST', '/contacts', { firstName: 'Олег' }, owner, extra)
    expect(first.status).toBe(201)
    expect(again.status).toBe(200)
    expect(again.body.record.id).toBe(first.body.record.id)
    expect((await call('GET', '/contacts')).body.items).toHaveLength(1)
  })

  it('validates typed custom properties, including required ones', async () => {
    const property = await call('POST', '/properties', {
      objectType: 'deal',
      key: 'segment',
      label: 'Сегмент',
      type: 'enum',
      options: [
        { value: 'smb', label: 'SMB' },
        { value: 'ent', label: 'Enterprise' },
      ],
      required: true,
    })
    expect(property.status).toBe(201)
    expect(
      (
        await call('POST', '/properties', {
          objectType: 'deal',
          key: 'segment',
          label: 'x',
          type: 'text',
        })
      ).status,
    ).toBe(409)
    const missing = await call('POST', '/deals', { name: 'A' })
    expect(missing.body.error.fields['properties.segment']).toBe('REQUIRED')
    const wrong = await call('POST', '/deals', { name: 'A', properties: { segment: 'mid' } })
    expect(wrong.body.error.fields['properties.segment']).toBe('INVALID')
    const unknown = await call('POST', '/deals', {
      name: 'A',
      properties: { segment: 'smb', other: 1 },
    })
    expect(unknown.body.error.fields['properties.other']).toBe('UNKNOWN')
    const ok = await call('POST', '/deals', { name: 'A', properties: { segment: 'smb' } })
    expect(ok.status).toBe(201)
    expect(ok.body.record.properties).toEqual({ segment: 'smb' })
  })

  it('tags records and filters by tag', async () => {
    const tag = (await call('POST', '/tags', { name: 'VIP' })).body.tag
    expect((await call('POST', '/tags', { name: 'vip' })).body.tag.id).toBe(tag.id)
    const a = (await call('POST', '/contacts', { firstName: 'A' })).body.record
    await call('POST', '/contacts', { firstName: 'B' })
    const tagged = await call('PATCH', `/contacts/${a.id}`, {
      expectedVersion: 1,
      tagIds: [tag.id],
    })
    expect(tagged.body.record.tagIds).toEqual([tag.id])
    expect(
      (await call('GET', `/contacts?tagId=${tag.id}`)).body.items.map((r: Json) => r.id),
    ).toEqual([a.id])
    expect(
      (await call('PATCH', `/contacts/${a.id}`, { expectedVersion: 2, tagIds: ['tag_nope'] })).body
        .error.fields.tagIds,
    ).toBe('INVALID')
  })

  it('assigns owners only from active members', async () => {
    const memberToken = await member('user_sales')
    void memberToken
    const owners = (await call('GET', '/owners')).body.owners.map((o: Json) => o.userId)
    expect(owners).toContain('user_sales')
    const contact = (await call('POST', '/contacts', { firstName: 'A', ownerUserId: 'user_sales' }))
      .body.record
    expect(contact.ownerUserId).toBe('user_sales')
    expect((await call('GET', '/contacts?ownerUserId=user_sales')).body.items).toHaveLength(1)
    const stranger = await call('POST', '/contacts', { firstName: 'A', ownerUserId: 'user_x' })
    expect(stranger.body.error.fields.ownerUserId).toBe('NOT_A_MEMBER')
  })
})

describe('CRM permissions and isolation', () => {
  it('members read and write but cannot delete, restore or change settings', async () => {
    const token = await member('user_member')
    const created = await call('POST', '/contacts', { firstName: 'M' }, token)
    expect(created.status).toBe(201)
    expect(created.body.record.ownerUserId).toBe('user_member')
    expect((await call('GET', '/contacts', undefined, token)).body.items).toHaveLength(1)
    const denied = await call('DELETE', `/contacts/${created.body.record.id}`, undefined, token)
    expect(denied.status).toBe(403)
    expect(denied.body.error.fields.required).toBe('crm.delete')
    expect((await call('GET', '/contacts?deleted=only', undefined, token)).status).toBe(403)
    expect(
      (await call('POST', '/pipelines', { name: 'P', stages: [{ name: 'S' }] }, token)).status,
    ).toBe(403)
    expect(
      (
        await call(
          'POST',
          '/properties',
          { objectType: 'contact', key: 'k', label: 'K', type: 'text' },
          token,
        )
      ).status,
    ).toBe(403)
  })

  it('admins manage settings and delete', async () => {
    const token = await member('user_admin', 'admin')
    const contact = (await call('POST', '/contacts', { firstName: 'A' }, token)).body.record
    expect((await call('DELETE', `/contacts/${contact.id}`, undefined, token)).status).toBe(200)
    expect(
      (await call('POST', '/pipelines', { name: 'P', stages: [{ name: 'S' }] }, token)).status,
    ).toBe(201)
  })

  it('requires a session and hides other workspaces and their records', async () => {
    const anonymous = await ctx.app.request(`${W}/contacts`)
    expect(anonymous.status).toBe(401)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_other',
      name: 'Other',
      baseCurrency: 'USD',
      timezone: 'UTC',
      locale: 'en-US',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const other = await ctx.app.request('/v1/workspaces/ws_other/crm/contacts', {
      headers: headers(owner),
    })
    expect(other.status).toBe(404)

    // A record id from another workspace is not found here, whatever the caller knows.
    const token = await member('user_other')
    await ctx.runtime.store.addMembership({
      workspaceId: 'ws_other',
      userId: 'user_other',
      role: 'owner',
    })
    const foreign = await ctx.app.request('/v1/workspaces/ws_other/crm/contacts', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ firstName: 'Foreign' }),
    })
    expect(foreign.status).toBe(201)
    const foreignId = ((await foreign.json()) as Json).record.id
    expect((await call('GET', `/contacts/${foreignId}`)).status).toBe(404)
    expect(
      (await call('PATCH', `/contacts/${foreignId}`, { expectedVersion: 1, firstName: 'x' }))
        .status,
    ).toBe(404)
    const mine = (await call('POST', '/companies', { name: 'Mine' })).body.record
    const crossLink = await call('POST', '/associations', {
      from: { type: 'company', id: mine.id },
      to: { type: 'contact', id: foreignId },
    })
    expect(crossLink.status).toBe(400)
    expect((await call('GET', '/contacts')).body.items).toHaveLength(0)
    // The other workspace's default pipeline speaks its own language.
    const otherPipelines = await ctx.app.request('/v1/workspaces/ws_other/crm/pipelines', {
      headers: headers(token),
    })
    expect(((await otherPipelines.json()) as Json).pipelines[0].name).toBe('Sales')
  })

  it('protects stages that still hold deals', async () => {
    const pipeline = (await call('GET', '/pipelines')).body.pipelines[0]
    await call('POST', '/deals', { name: 'D' })
    const busy = await call('DELETE', `/pipelines/${pipeline.id}/stages/${pipeline.stages[0].id}`)
    expect(busy.status).toBe(409)
    expect(busy.body.error.code).toBe('STAGE_IN_USE')
    const empty = await call('DELETE', `/pipelines/${pipeline.id}/stages/${pipeline.stages[3].id}`)
    expect(empty.status).toBe(204)
    const after = (await call('GET', '/pipelines')).body.pipelines[0].stages
    expect(after.map((s: Json) => s.position)).toEqual([0, 1, 2, 3, 4])
    const moved = await call('PATCH', `/pipelines/${pipeline.id}/stages/${after[4].id}`, {
      position: 0,
    })
    expect(moved.body.stage.position).toBe(0)
    expect(
      (await call('PATCH', `/pipelines/${pipeline.id}`, { archived: true })).body.error.code,
    ).toBe('DEFAULT_PIPELINE')
  })
})

describe('CRM record scope', () => {
  it('keeps a page inside the records the actor may read', async () => {
    const token = await member('user_scoped')
    const mine = await call('POST', '/contacts', { firstName: 'Mine' }, token)
    expect(mine.status).toBe(201)
    tick()
    expect((await call('POST', '/contacts', { firstName: 'Other' })).status).toBe(201)
    tick()
    expect((await call('POST', '/contacts', { firstName: 'Newer' })).status).toBe(201)
    const own = { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' }
    const created = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/access/permission-sets`,
      {
        method: 'POST',
        headers: headers(owner),
        body: JSON.stringify({ name: 'Только свои', grants: { contact: own, '*': own } }),
      },
    )
    expect(created.status).toBe(201)
    const setId = ((await created.json()) as { permissionSet: { permissionSetId: string } })
      .permissionSet.permissionSetId
    const assigned = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/access/assignments/user_scoped`,
      {
        method: 'PUT',
        headers: headers(owner),
        body: JSON.stringify({ permissionSetId: setId }),
      },
    )
    expect(assigned.status).toBe(200)
    const page = await call('GET', '/contacts?limit=1', undefined, token)
    expect(page.status).toBe(200)
    expect(page.body.items).toEqual([expect.objectContaining({ id: mine.body.record.id })])
  })
})
