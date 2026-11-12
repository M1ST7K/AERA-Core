import type { AuthSessionDto, RevenueDto } from '@aera/contracts'
import { dealAmountIsRevenue, MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = (access = token) => ({
  authorization: `Bearer ${access}`,
  'content-type': 'application/json',
  'idempotency-key': `idem_${Math.random().toString(36).slice(2, 12)}`,
})

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = auth(),
) {
  return ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

describe('native records', () => {
  it('keeps an empty list distinct from a missing row and does not invent revenue', async () => {
    expect(dealAmountIsRevenue()).toBe(false)
    const empty = await call('GET', '/records/contacts', undefined, {
      authorization: auth().authorization,
    })
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({
      object: 'contact',
      items: [],
      page: { limit: 50, nextCursor: null },
    })
    const missing = await call('GET', '/records/contacts/cnt_missing', undefined, {
      authorization: auth().authorization,
    })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: 'RECORD_NOT_FOUND' } })

    const before = await ctx.app.request(
      '/v1/workspaces/' + DEMO_WORKSPACE_ID + '/revenue?from=2026-09-01&to=2026-09-30',
      {
        headers: { authorization: auth().authorization },
      },
    )
    const beforeRevenue = ((await before.json()) as RevenueDto).metrics.map((metric) => [
      metric.key,
      metric.value,
    ])
    const pipeline = await call('POST', '/records/pipelines', {
      name: 'Sales',
      stages: [{ name: 'Open', position: 0 }],
    })
    expect(pipeline.status).toBe(201)
    const created = (await pipeline.json()) as { id: string; stages: Array<{ id: string }> }
    const deal = await call('POST', '/records/deals', {
      name: 'North',
      amountMinor: 150000,
      currency: 'rub',
      pipelineId: created.id,
      stageId: created.stages[0]?.id,
      ownerId: DEMO_USER_ID,
    })
    expect(deal.status).toBe(201)
    const dealBody = (await deal.json()) as { amountMinor: number; currency: string }
    expect(dealBody).toMatchObject({ amountMinor: 150000, currency: 'RUB' })
    const after = await ctx.app.request(
      '/v1/workspaces/' + DEMO_WORKSPACE_ID + '/revenue?from=2026-09-01&to=2026-09-30',
      {
        headers: { authorization: auth().authorization },
      },
    )
    const afterRevenue = ((await after.json()) as RevenueDto).metrics.map((metric) => [
      metric.key,
      metric.value,
    ])
    expect(afterRevenue).toEqual(beforeRevenue)
    expect(JSON.stringify(afterRevenue)).not.toContain('150000')
  })

  it('returns board totals over every matching deal and the linked names', async () => {
    const pipeline = await call('POST', '/records/pipelines', {
      name: 'Board',
      stages: [
        { name: 'New', position: 0 },
        { name: 'Offer', position: 1 },
      ],
    })
    const created = (await pipeline.json()) as { id: string; stages: Array<{ id: string }> }
    const [first, second] = created.stages
    const company = (await (
      await call('POST', '/records/companies', { name: 'Romashka' })
    ).json()) as { id: string }
    const contact = (await (
      await call('POST', '/records/contacts', { displayName: 'Ivan Petrov' })
    ).json()) as { id: string }
    const deals: Array<[number | null, string | null, string | undefined]> = [
      [100000, 'RUB', first?.id],
      [50000, 'RUB', first?.id],
      [null, null, first?.id],
      [2000, 'USD', second?.id],
    ]
    for (const [amountMinor, currency, stageId] of deals)
      expect(
        (
          await call('POST', '/records/deals', {
            name: `Deal ${amountMinor ?? 'none'}`,
            pipelineId: created.id,
            stageId,
            companyId: company.id,
            contactId: contact.id,
            ...(amountMinor === null ? {} : { amountMinor, currency }),
          })
        ).status,
      ).toBe(201)
    const listed = await call('GET', `/records/deals?pipelineId=${created.id}&limit=1`, undefined, {
      authorization: auth().authorization,
    })
    const body = (await listed.json()) as {
      items: Array<{ companyName: string | null; contactName: string | null }>
      totals: { count: number; stages: unknown[] }
    }
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ companyName: 'Romashka', contactName: 'Ivan Petrov' })
    expect(body.totals.count).toBe(4)
    expect(body.totals.stages).toEqual(
      expect.arrayContaining([
        { stageId: first?.id, count: 3, amounts: [{ currency: 'RUB', amountMinor: 150000 }] },
        { stageId: second?.id, count: 1, amounts: [{ currency: 'USD', amountMinor: 2000 }] },
      ]),
    )
  })

  it('lists the calls of a deal: logged on it or with its client phone', async () => {
    const pipeline = (await (
      await call('POST', '/records/pipelines', {
        name: 'Calls',
        stages: [{ name: 'New', position: 0 }],
      })
    ).json()) as { id: string; stages: Array<{ id: string }> }
    const company = (await (
      await call('POST', '/records/companies', { name: 'Callers Inc' })
    ).json()) as {
      id: string
    }
    const contact = (await (
      await call('POST', '/records/contacts', {
        displayName: 'Caller',
        phone: '+7 (999) 123-45-67',
        companyId: company.id,
      })
    ).json()) as { id: string }
    const deal = (await (
      await call('POST', '/records/deals', {
        name: 'Phone deal',
        pipelineId: pipeline.id,
        stageId: pipeline.stages[0]?.id,
        contactId: contact.id,
      })
    ).json()) as { id: string }
    const log = (extra: Record<string, unknown>) =>
      call('POST', '/sales-operations', {
        action: 'log_call',
        origin: 'user',
        confirm: true,
        direction: 'inbound',
        outcome: 'answered',
        durationSeconds: 65,
        occurredAt: new Date().toISOString(),
        ...extra,
      })
    expect(
      (await log({ phone: '89991234567', subjectType: 'telephony_call', subjectId: 'ext_1' }))
        .status,
    ).toBeLessThan(300)
    expect(
      (await log({ subjectType: 'deal', subjectId: deal.id, direction: 'outbound' })).status,
    ).toBeLessThan(300)
    expect(
      (await log({ phone: '+7 900 000-00-00', subjectType: 'telephony_call', subjectId: 'ext_2' }))
        .status,
    ).toBeLessThan(300)
    const listed = (await (await call('GET', `/records/deals/${deal.id}/calls`)).json()) as {
      items: Array<{ direction: string; durationSeconds: number }>
    }
    expect(listed.items.map((item) => item.direction).sort()).toEqual(['inbound', 'outbound'])
    expect((await call('GET', '/records/deals/deal_missing/calls')).status).toBe(404)
    // A contact sees calls with its own phone; a company those with its people's phones.
    for (const path of [
      `/records/contacts/${contact.id}/calls`,
      `/records/companies/${company.id}/calls`,
    ]) {
      const rows = (await (await call('GET', path)).json()) as {
        items: Array<{ direction: string }>
      }
      expect(rows.items.map((item) => item.direction)).toEqual(['inbound'])
    }
  })

  it('keeps a stage kind and a lost reason only while the deal is lost', async () => {
    const pipeline = (await (
      await call('POST', '/records/pipelines', {
        name: 'Outcome',
        stages: [
          { name: 'New', position: 0 },
          { name: 'Won', position: 1, kind: 'won' },
          { name: 'Lost', position: 2, kind: 'lost' },
        ],
      })
    ).json()) as { id: string; stages: Array<{ id: string; kind: string; version: number }> }
    expect(pipeline.stages.map((stage) => stage.kind)).toEqual(['open', 'won', 'lost'])
    const [open, , lost] = pipeline.stages
    const deal = (await (
      await call('POST', '/records/deals', {
        name: 'Maybe',
        pipelineId: pipeline.id,
        stageId: open?.id,
      })
    ).json()) as { id: string; version: number }
    const ignored = (await (
      await call('PATCH', `/records/deals/${deal.id}`, {
        version: deal.version,
        lostReason: 'Price',
      })
    ).json()) as { version: number; lostReason: string | null }
    expect(ignored.lostReason).toBeNull()
    const moved = (await (
      await call('PATCH', `/records/deals/${deal.id}`, {
        version: ignored.version,
        stageId: lost?.id,
        lostReason: ' Price ',
      })
    ).json()) as { version: number; lostReason: string | null }
    expect(moved.lostReason).toBe('Price')
    const reopened = (await (
      await call('PATCH', `/records/deals/${deal.id}`, {
        version: moved.version,
        stageId: open?.id,
      })
    ).json()) as { lostReason: string | null }
    expect(reopened.lostReason).toBeNull()
    const renamed = await call('PATCH', `/records/pipelines/${pipeline.id}/stages/${open?.id}`, {
      version: open?.version,
      kind: 'nonsense',
    })
    expect(renamed.status).toBe(400)
  })

  it('asks for the fields a stage requires when a deal arrives there', async () => {
    const pipeline = (await (
      await call('POST', '/records/pipelines', {
        name: 'Gate',
        stages: [
          { name: 'New', position: 0 },
          { name: 'Offer', position: 1, requiredFields: ['amount', 'closeDate'] },
          { name: 'Lost', position: 2, kind: 'lost' },
        ],
      })
    ).json()) as {
      id: string
      stages: Array<{ id: string; version: number; requiredFields: string[] }>
    }
    const [open, offer, lost] = pipeline.stages
    expect(offer?.requiredFields).toEqual(['amount', 'closeDate'])
    const blockedCreate = await call('POST', '/records/deals', {
      name: 'Too early',
      pipelineId: pipeline.id,
      stageId: offer?.id,
    })
    expect(blockedCreate.status).toBe(400)
    expect(await blockedCreate.text()).toContain('REQUIRED_FOR_STAGE')
    const deal = (await (
      await call('POST', '/records/deals', {
        name: 'Gate deal',
        pipelineId: pipeline.id,
        stageId: open?.id,
      })
    ).json()) as { id: string; version: number }
    const blocked = await call('PATCH', `/records/deals/${deal.id}`, {
      version: deal.version,
      stageId: offer?.id,
      amountMinor: 500000,
      currency: 'RUB',
    })
    expect(blocked.status).toBe(400)
    const body = await blocked.text()
    expect(body).toContain('closeDate')
    expect(body).not.toContain('"amount"')
    const moved = await call('PATCH', `/records/deals/${deal.id}`, {
      version: deal.version,
      stageId: offer?.id,
      amountMinor: 500000,
      currency: 'RUB',
      closeDate: '2026-12-01',
    })
    expect(moved.status).toBe(200)
    const lostRule = (await (
      await call('PATCH', `/records/pipelines/${pipeline.id}/stages/${lost?.id}`, {
        version: lost?.version,
        requiredFields: ['lostReason'],
      })
    ).json()) as { requiredFields: string[] }
    expect(lostRule.requiredFields).toEqual(['lostReason'])
    const moving = (await moved.json()) as { version: number }
    const noReason = await call('PATCH', `/records/deals/${deal.id}`, {
      version: moving.version,
      stageId: lost?.id,
    })
    expect(noReason.status).toBe(400)
    const withReason = await call('PATCH', `/records/deals/${deal.id}`, {
      version: moving.version,
      stageId: lost?.id,
      lostReason: 'Price',
    })
    expect(withReason.status).toBe(200)
    const bad = await call('PATCH', `/records/pipelines/${pipeline.id}/stages/${open?.id}`, {
      version: open?.version,
      requiredFields: ['Not a key!'],
    })
    expect(bad.status).toBe(400)
  })

  it('stores the richer field types the CRM already knows', async () => {
    const define = async (key: string, type: string, extra: Record<string, unknown> = {}) =>
      (
        await call('POST', '/records/properties', {
          key,
          label: key,
          type,
          appliesTo: 'contact',
          ...extra,
        })
      ).status
    expect(await define('channels', 'multi_enum', { options: ['email', 'phone', 'chat'] })).toBe(
      201,
    )
    expect(await define('site', 'url')).toBe(201)
    expect(await define('backup_phone', 'phone')).toBe(201)
    expect(await define('notes_long', 'textarea')).toBe(201)
    expect(await define('broken', 'multi_enum')).toBe(400)
    const created = await call('POST', '/records/contacts', {
      displayName: 'Typed',
      properties: [
        { key: 'channels', value: ['email', 'chat'] },
        { key: 'site', value: 'https://typed.example' },
        { key: 'backup_phone', value: '+7 999 000-00-01' },
        { key: 'notes_long', value: 'Line one\nLine two' },
      ],
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { properties: Array<{ key: string; value: unknown }> }
    expect(body.properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'channels', value: ['email', 'chat'] }),
        expect.objectContaining({ key: 'site', value: 'https://typed.example' }),
      ]),
    )
    const rejected = await call('POST', '/records/contacts', {
      displayName: 'Typed bad',
      properties: [
        { key: 'channels', value: ['fax'] },
        { key: 'site', value: 'not a url' },
      ],
    })
    expect(rejected.status).toBe(400)
  })

  it('gives the deal card its client and company without a second request', async () => {
    const pipeline = (await (
      await call('POST', '/records/pipelines', {
        name: 'Card',
        stages: [{ name: 'New', position: 0 }],
      })
    ).json()) as { id: string; stages: Array<{ id: string }> }
    const company = (await (
      await call('POST', '/records/companies', { name: 'Vector', domain: 'vector.ru' })
    ).json()) as { id: string }
    const contact = (await (
      await call('POST', '/records/contacts', {
        displayName: 'Oleg',
        email: 'oleg@vector.ru',
        phone: '+79990000001',
        companyId: company.id,
      })
    ).json()) as { id: string }
    const deal = (await (
      await call('POST', '/records/deals', {
        name: 'Annual',
        pipelineId: pipeline.id,
        stageId: pipeline.stages[0]?.id,
        contactId: contact.id,
      })
    ).json()) as { id: string; linked: unknown }
    expect(deal.linked).toEqual({
      company: null,
      contact: {
        id: contact.id,
        name: 'Oleg',
        email: 'oleg@vector.ru',
        phone: '+79990000001',
        companyId: company.id,
      },
    })
    const read = await call('GET', `/records/deals/${deal.id}`, undefined, {
      authorization: auth().authorization,
    })
    const body = (await read.json()) as { linked: { contact: { name: string } | null } }
    expect(body.linked.contact?.name).toBe('Oleg')
  })

  it('rejects a member write, an unconfirmed AI change, a bad owner and another workspace', async () => {
    const at = new Date().toISOString()
    await ctx.auth.store.ensureUser({
      id: 'usr_records_member',
      email: 'records-member@example.com',
      displayName: 'Member',
      createdAt: at,
      emailVerifiedAt: at,
    })
    expect(
      (await call('POST', '/members', { email: 'records-member@example.com', role: 'member' }))
        .status,
    ).toBe(201)
    const memberToken = (await ctx.auth.issueSession('usr_records_member', 'test')).accessToken
    const denied = await call(
      'POST',
      '/records/contacts',
      { displayName: 'Ada' },
      auth(memberToken),
    )
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({
      error: { code: 'PERMISSION_DENIED', requiredPermission: 'records.write' },
    })
    const read = await call('GET', '/records/contacts', undefined, {
      authorization: `Bearer ${memberToken}`,
    })
    expect(read.status).toBe(200)

    const ai = await call('POST', '/records/contacts', { displayName: 'Ada', origin: 'AI' })
    expect(ai.status).toBe(403)
    expect(await ai.json()).toMatchObject({ error: { code: 'AI_CONFIRMATION_REQUIRED' } })
    expect(
      (await call('GET', '/records/contacts', undefined, { authorization: auth().authorization }))
        .status,
    ).toBe(200)
    expect(
      (
        (await (
          await call('GET', '/records/contacts', undefined, { authorization: auth().authorization })
        ).json()) as { items: unknown[] }
      ).items,
    ).toEqual([])

    const stranger = await call('POST', '/records/contacts', {
      displayName: 'Ada',
      ownerId: 'usr_records_member_missing',
    })
    expect(stranger.status).toBe(400)
    expect(await stranger.json()).toMatchObject({ error: { fields: { ownerId: 'INVALID_ID' } } })

    await ctx.runtime.store.createOwnedWorkspace(
      {
        id: 'ws_other_records',
        name: 'Other',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      },
      'usr_records_member',
    )
    const other = await ctx.app.request('/v1/workspaces/ws_other_records/records/contacts', {
      method: 'POST',
      headers: auth(memberToken),
      body: JSON.stringify({ displayName: 'Other Person' }),
    })
    expect(other.status).toBe(201)
    const otherId = ((await other.json()) as { id: string }).id
    const ownerOther = await ctx.app.request('/v1/workspaces/ws_other_records/records/contacts', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ displayName: 'Hidden' }),
    })
    expect(ownerOther.status).toBe(404)

    const created = await call('POST', '/records/contacts', {
      displayName: 'Ada',
      email: 'ada@example.com',
      origin: 'AI',
      confirmed: true,
    })
    expect(created.status).toBe(201)
    const contact = (await created.json()) as { id: string; audit: Array<{ origin: string }> }
    expect(contact.audit[0]?.origin).toBe('AI')
    const leaked = await call('POST', '/records/associations', {
      type: 'contact_company',
      fromObject: 'contact',
      fromId: contact.id,
      toObject: 'company',
      toId: otherId,
    })
    expect(leaked.status).toBe(404)
    const links = await call('GET', '/records/associations', undefined, {
      authorization: auth().authorization,
    })
    expect(await links.json()).toMatchObject({ items: [] })
  })

  it('updates, pages, saves a view, moves a stage, merges only an exact duplicate and restores', async () => {
    const pipeline = (await (
      await call('POST', '/records/pipelines', {
        name: 'Sales',
        stages: [{ name: 'Open' }, { name: 'Won' }],
      })
    ).json()) as {
      id: string
      stages: Array<{ id: string; name: string }>
    }
    const open = pipeline.stages.find((stage) => stage.name === 'Open')!
    const won = pipeline.stages.find((stage) => stage.name === 'Won')!
    const first = (await (
      await call('POST', '/records/deals', {
        name: 'Same',
        pipelineId: pipeline.id,
        stageId: open.id,
        companyId: null,
      })
    ).json()) as {
      id: string
      version: number
    }
    const second = (await (
      await call('POST', '/records/deals', {
        name: 'Same',
        pipelineId: pipeline.id,
        stageId: open.id,
      })
    ).json()) as { id: string }
    const fuzzy = await call('POST', '/records/deals', {
      name: 'Same-ish',
      pipelineId: pipeline.id,
      stageId: open.id,
    })
    const fuzzyId = ((await fuzzy.json()) as { id: string }).id
    const groups = await call('GET', '/records/duplicates?object=deal', undefined, {
      authorization: auth().authorization,
    })
    const groupBody = (await groups.json()) as { groups: Array<{ ids: string[] }> }
    expect(
      groupBody.groups.some(
        (group) => group.ids.includes(first.id) && group.ids.includes(second.id),
      ),
    ).toBe(true)
    expect(groupBody.groups.some((group) => group.ids.includes(fuzzyId))).toBe(false)
    const refused = await call('POST', `/records/deals/${first.id}/merge`, { sourceId: fuzzyId })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: { code: 'MERGE_NOT_DETERMINISTIC' } })
    const merged = await call('POST', `/records/deals/${first.id}/merge`, { sourceId: second.id })
    expect(merged.status).toBe(200)
    expect((await merged.json()) as { merges: unknown[] }).toMatchObject({
      merges: [{ sourceId: second.id, match: 'deal' }],
    })

    const stale = await call('PATCH', `/records/deals/${first.id}`, { version: 1, stageId: won.id })
    expect(stale.status).toBe(409)
    const current = (await (
      await call('GET', `/records/deals/${first.id}`, undefined, {
        authorization: auth().authorization,
      })
    ).json()) as { version: number }
    const moved = await call('PATCH', `/records/deals/${first.id}`, {
      version: current.version,
      stageId: won.id,
    })
    expect(moved.status).toBe(200)
    const movedBody = (await moved.json()) as { stageId: string; audit: Array<{ action: string }> }
    expect(movedBody.stageId).toBe(won.id)
    expect(movedBody.audit.some((event) => event.action === 'stage')).toBe(true)

    const view = await call('POST', '/records/views', {
      name: 'Won',
      object: 'deal',
      visibility: 'shared',
      filters: { stageId: won.id },
      sort: '-updatedAt',
      layout: 'board',
      columns: ['name'],
    })
    expect(view.status).toBe(201)
    const viewId = ((await view.json()) as { id: string }).id
    const listed = await call('GET', `/records/deals?viewId=${viewId}`, undefined, {
      authorization: auth().authorization,
    })
    const items = ((await listed.json()) as { items: Array<{ id: string }> }).items
    expect(items.map((item) => item.id)).toContain(first.id)
    expect(items.map((item) => item.id)).not.toContain(fuzzyId)

    const deleted = await call('DELETE', `/records/deals/${fuzzyId}`)
    expect(deleted.status).toBe(204)
    const visible = await call('GET', '/records/deals', undefined, {
      authorization: auth().authorization,
    })
    expect(
      ((await visible.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id),
    ).not.toContain(fuzzyId)
    const gone = await call('GET', `/records/deals/${fuzzyId}`, undefined, {
      authorization: auth().authorization,
    })
    expect(gone.status).toBe(200)
    expect(await gone.json()).toMatchObject({ deletedAt: expect.any(String) })
    const restored = await call('POST', `/records/deals/${fuzzyId}/restore`, { origin: 'user' })
    expect(restored.status).toBe(200)
    const replay = await call(
      'POST',
      '/records/contacts',
      { displayName: 'Once' },
      { ...auth(), 'idempotency-key': 'idem_once_1' },
    )
    const again = await call(
      'POST',
      '/records/contacts',
      { displayName: 'Twice' },
      { ...auth(), 'idempotency-key': 'idem_once_1' },
    )
    expect(replay.status).toBe(201)
    expect(again.status).toBe(409)
  })
})
