import { MVP_ENTITLEMENTS, PlatformRuleError } from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const AT = '2026-10-23T12:00:00.000Z'
let database: Awaited<ReturnType<typeof createPgliteDb>>
let memory: MemoryTenantStore
let sqlStore: DrizzleTenantStore

beforeAll(async () => {
  database = await createPgliteDb()
  memory = new MemoryTenantStore()
  sqlStore = new DrizzleTenantStore(database.db)
  for (const store of [memory, sqlStore]) {
    for (const id of ['ws_a', 'ws_b']) {
      await store.createWorkspace({
        id,
        name: id,
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
    }
  }
}, 60_000)

afterAll(async () => {
  await database?.close()
})

describe.each(['memory', 'sql'] as const)('platform store parity: %s', (kind) => {
  const store = (): TenantStore => (kind === 'memory' ? memory : sqlStore)

  it('stores typed property values, pages records, and hides other workspaces', async () => {
    const repo = await store().forWorkspace('ws_a')
    const definition = await repo.createCustomDefinition({
      id: `cod_${kind}`,
      apiName: 'shipment',
      label: 'Shipment',
      at: AT,
      actorId: 'owner',
    })
    const name = await repo.addCustomProperty({
      id: `cop_${kind}_name`,
      definitionId: definition.id,
      key: 'name',
      label: 'Name',
      valueType: 'string',
      required: true,
      at: AT,
      actorId: 'owner',
    })
    await repo.addCustomProperty({
      id: `cop_${kind}_count`,
      definitionId: definition.id,
      key: 'count',
      label: 'Count',
      valueType: 'number',
      required: false,
      at: AT,
      actorId: 'owner',
    })
    const first = await repo.createCustomRecord({
      id: `cor_${kind}_a`,
      definitionId: definition.id,
      values: { name: 'Alpha', count: 0 },
      at: AT,
      actorId: 'owner',
    })
    const second = await repo.createCustomRecord({
      id: `cor_${kind}_b`,
      definitionId: definition.id,
      values: { name: 'Beta' },
      at: AT,
      actorId: 'owner',
    })
    expect(first.values).toEqual({ name: 'Alpha', count: 0 })
    expect(second.values['count']).toBeNull()
    expect(name.required).toBe(true)
    const page = await repo.listCustomRecords({
      definitionId: definition.id,
      limit: 1,
      cursor: null,
      filterProperty: null,
      filterEquals: null,
    })
    expect(page.records).toHaveLength(1)
    expect(page.nextCursor).toBe(page.records[0]?.id)
    const filtered = await repo.listCustomRecords({
      definitionId: definition.id,
      limit: 10,
      cursor: null,
      filterProperty: 'name',
      filterEquals: 'Beta',
    })
    expect(filtered.records.map((record) => record.id)).toEqual([`cor_${kind}_b`])
    const other = await store().forWorkspace('ws_b')
    expect(await other.listCustomDefinitions()).toEqual([])
    await expect(
      repo.createCustomRecord({
        id: `cor_${kind}_bad`,
        definitionId: definition.id,
        values: { name: 'Nope', unknown: true },
        at: AT,
        actorId: 'owner',
      }),
    ).rejects.toBeInstanceOf(PlatformRuleError)
  })

  it('revokes an extension only after confirmation and publishes only the published slug', async () => {
    const repo = await store().forWorkspace('ws_a')
    const extension = await repo.installExtension({
      id: `ext_${kind}`,
      key: 'record.activity',
      config: { label: 'Activity' },
      at: AT,
      actorId: 'owner',
    })
    await expect(
      repo.revokeExtension({ id: extension.id, confirm: false, at: AT, actorId: 'owner' }),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
    expect((await repo.listExtensions()).find((item) => item.id === extension.id)?.status).toBe(
      'installed',
    )
    expect(
      (await repo.revokeExtension({ id: extension.id, confirm: true, at: AT, actorId: 'owner' }))
        .status,
    ).toBe('revoked')
    const draft = await repo.saveContent({
      id: `cnt_${kind}`,
      kind: 'page',
      slug: `note-${kind}`,
      title: 'Note',
      body: 'Hidden',
      seoTitle: null,
      seoDescription: null,
      at: AT,
      actorId: 'owner',
    })
    expect(await store().findPublishedContent(draft.slug)).toBeNull()
    await repo.publishContent({ id: draft.id, at: AT, actorId: 'owner' })
    expect((await store().findPublishedContent(draft.slug))?.body).toBe('Hidden')
    const other = await store().forWorkspace('ws_b')
    await other.saveContent({
      id: `cnt_${kind}_draft`,
      kind: 'page',
      slug: `secret-${kind}`,
      title: 'Secret',
      body: 'Draft',
      seoTitle: 'Secret',
      seoDescription: null,
      at: AT,
      actorId: 'owner',
    })
    expect(await store().findPublishedContent(`secret-${kind}`)).toBeNull()
    const audits = await repo.listAudit()
    expect(
      audits.some(
        (entry) => entry.action === 'platform_extension_changed' && entry.workspaceId === 'ws_a',
      ),
    ).toBe(true)
    expect(audits.every((entry) => entry.workspaceId === 'ws_a')).toBe(true)
  })
})
